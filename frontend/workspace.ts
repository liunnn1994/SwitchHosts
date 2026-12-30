import { signal, Storage } from "nsh";
import { createSharedStorage, type Backend } from "./sharedStorage";
import { draftStorageKey, type Snapshot } from "./hosts";

type Query = { value: string; regex: boolean; caseSensitive: boolean };
function recent<T extends Query | string>(list: T[]) {
  const seen = new Set<string>();
  return list
    .filter((row) => {
      const key = typeof row === "string" ? row : row.value;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20);
}
type Directory = Pick<Snapshot, "draftScope" | "previousDraftScope">;

export function createWorkspace<T extends Directory>(
  publish: (data: T) => void,
  storage: Backend = Storage,
) {
  const shared = createSharedStorage(storage);
  const ready = signal("");
  const failure = signal("");
  const queries = signal<Query[]>([]);
  const replacements = signal<string[]>([]);

  type HistoryName = "queries" | "replacements";
  const damagedHistory = signal<{ name: HistoryName; key: string; raw: string }[]>([]);
  const canRemember = (name: HistoryName) =>
    !!ready() && !damagedHistory().some((entry) => entry.name === name);

  // Only operations that cannot apply profiles may bypass a failed migration.
  function canRequest(action: string) {
    return (
      !!ready() ||
      [
        "state",
        "export",
        "preview",
        "fetchBackup",
        "legacyBackup",
        "switchDirectory",
        "localSettings",
        "setDockHidden",
        "saveCommand",
        "checkUpdate",
        "webControl",
        "network",
        "recording",
        "deleteHistory",
        "clearHistory",
        "deleteCommand",
        "clearCommands",
        "acceptPending",
      ].includes(action)
    );
  }

  let generation = 0;
  function invalidate() {
    generation++;
    ready.set("");
  }
  let pendingOwner = "";
  async function persistHistoryOwner() {
    if (!pendingOwner) return;
    const target = pendingOwner;
    let owner = await shared.get("legacyHistoryScope");
    if (
      !owner &&
      ((await shared.get("queries")) != null || (await shared.get("replacements")) != null)
    ) {
      await shared.update("legacyHistoryScope", (current) => {
        owner = current || target;
        return owner;
      });
    }
    if (pendingOwner === target) pendingOwner = "";
    return owner;
  }

  async function activate(data: T) {
    // The backend has already committed this directory. Client storage can be retried independently.
    const switched = ready() !== data.draftScope;
    if (switched) {
      invalidate();
      damagedHistory.set([]);
      queries.set([]);
      replacements.set([]);
      failure.set("");
    }
    publish(data);
    if (!switched) return;
    const version = generation;
    try {
      const scope = data.draftScope;
      pendingOwner ||= scope;
      const owner = await persistHistoryOwner();
      if (version !== generation) return;
      await migrateScope(data);
      if (version !== generation) return;
      await loadHistories(scope, owner === scope, version);
      if (version !== generation) return;
      failure.set("");
      ready.set(data.draftScope);
    } catch (error) {
      if (version === generation) failure.set(String(error));
    }
  }
  async function migrateScope(data: Directory) {
    const old = data.previousDraftScope,
      scope = data.draftScope;
    if (!old || old === scope) return;
    const marker = "migratedScope:" + scope;
    if (await shared.get(marker)) return;
    const prefix = draftStorageKey(old, "");
    const keys = await shared.keys();
    let found = false;
    for (const key of keys) {
      const to = key.startsWith(prefix)
        ? draftStorageKey(scope, key.slice(prefix.length))
        : key === "queries:" + old
          ? "queries:" + scope
          : key === "replacements:" + old
            ? "replacements:" + scope
            : "";
      if (!to) continue;
      found = true;
      await shared.moveIfMissing(key, to);
    }
    if (found) await shared.update(marker, () => "1");
  }

  type Damage = ReturnType<typeof damagedHistory>;
  function parseHistory(name: HistoryName, key: string, raw: string | null, damaged: Damage) {
    if (raw == null) return [];
    try {
      const rows = JSON.parse(raw);
      if (
        Array.isArray(rows) &&
        rows.every(
          (row) =>
            typeof row === "string" ||
            (name === "queries" &&
              typeof row?.value === "string" &&
              typeof row.regex === "boolean" &&
              typeof row.caseSensitive === "boolean"),
        )
      ) {
        return name === "queries"
          ? rows.map((q) =>
              typeof q === "string" ? { value: q, regex: false, caseSensitive: true } : q,
            )
          : rows;
      }
    } catch {
      // Keep the original available for recovery.
    }
    damaged.push({ name, key, raw });
    return [];
  }

  async function remember(value: Query | string) {
    const name = typeof value === "string" ? "replacements" : "queries";
    if (!value || !canRemember(name)) return;
    const version = generation;
    const scope = ready(),
      key = name + ":" + scope;
    const damaged: Damage = [];
    let merged: (Query | string)[] = [];
    await shared.update(key, (raw) => {
      const stored = parseHistory(name, key, raw, damaged);
      if (damaged.length) return;
      merged = recent([value, ...stored]);
      return JSON.stringify(merged);
    });
    if (version !== generation || scope !== ready()) return;
    if (damaged.length) {
      if (canRemember(name)) damagedHistory.update((list) => [...list, ...damaged]);
      return;
    }
    if (name === "queries") queries.set(merged as Query[]);
    else replacements.set(merged as string[]);
  }

  async function loadHistories(scope: string, migrate: boolean, version: number) {
    const damaged: Damage = [];
    async function loadHistory(name: HistoryName) {
      const key = name + ":" + scope;
      const legacy = migrate ? await shared.get(name) : null;
      if (legacy == null) return recent(parseHistory(name, key, await shared.get(key), damaged));
      let values: (Query | string)[] = [];
      await shared.update(key, (raw) => {
        values = recent([
          ...parseHistory(name, key, raw, damaged),
          ...parseHistory(name, name, legacy, damaged),
        ]);
        if (!damaged.some((entry) => entry.name === name)) return JSON.stringify(values);
      });
      if (!damaged.some((entry) => entry.name === name))
        await shared.update(name, (raw) => (raw === legacy ? null : undefined));
      return values;
    }
    const search = await loadHistory("queries");
    const replace = await loadHistory("replacements");
    if (version !== generation) return;
    queries.set(search as Query[]);
    replacements.set(replace as string[]);
    damagedHistory.set(damaged);
  }

  async function resetHistory() {
    const version = generation;
    const scope = ready();
    if (!scope) return;
    for (const { key, raw } of damagedHistory()) {
      if ((await shared.get(key)) !== raw) continue;
      if (version !== generation) return;
      await storage.setItem("damaged:" + scope + ":" + key + ":" + Date.now(), raw);
      await shared.update(key, (current) =>
        version === generation && current === raw ? null : undefined,
      );
    }
    if (version === generation)
      await loadHistories(scope, (await shared.get("legacyHistoryScope")) === scope, version);
  }

  return {
    activate,
    invalidate,
    persistHistoryOwner,
    ready,
    failure,
    queries,
    replacements,
    damagedHistory,
    resetHistory,
    canRemember,
    remember,
    canRequest,
  };
}
