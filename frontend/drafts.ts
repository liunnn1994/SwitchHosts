import { createSharedStorage, type Backend } from "./sharedStorage";

export type Draft = { id: string; base: string; text: string; pending?: string };

export function createDraftStore(storage?: Backend) {
  const records = createSharedStorage(storage);
  // Read failures have no observed bytes. Keep the last known draft across repeated attempts.
  type Failure =
    | { kind: "read"; previous?: Draft }
    | { kind: "write"; raw: string | null; draft: Draft };
  const failed = new Map<string, Failure>();
  function matchesFailure(key: string, raw: string | null, id: string) {
    const failure = failed.get(key);
    if (!failure) return false;
    return failure.kind === "write"
      ? raw === failure.raw
      : sameDraft(parseDraft(raw, id), failure.previous);
  }
  async function save(key: string, d: Draft, previous: Draft | undefined, conflict: () => Error) {
    let read = false;
    let checked: string | null | undefined;
    let next = d;
    try {
      await records.update(key, (raw) => {
        read = true;
        const stored = parseDraft(raw, d.id);
        const retry = failed.get(key);
        if (retry) {
          if (!matchesFailure(key, raw, d.id)) throw conflict();
          if (retry.kind === "write" && retry.draft.pending !== undefined)
            next = { ...d, pending: retry.draft.pending };
        } else if (!sameDraft(stored, previous)) {
          // Another tab may have marked this exact edit pending, or just committed it.
          if (previous && stored?.text === previous.text && stored.base === previous.base) {
            next = { ...d, pending: stored.pending };
          } else if (previous && !stored) {
            if (previous.text !== previous.base) next = { ...d, pending: previous.text };
          } else throw conflict();
        }
        checked = raw;
        return next.text === next.base && next.pending === undefined ? null : JSON.stringify(next);
      });
    } catch (error) {
      if (!read && !failed.has(key)) failed.set(key, { kind: "read", previous });
      if (checked !== undefined) failed.set(key, { kind: "write", raw: checked, draft: next });
      throw error;
    }
    failed.delete(key);
    return next;
  }
  async function discard(
    key: string,
    id: string,
    expected: Draft | undefined,
    broken: string | null,
    check?: () => void,
  ) {
    let replaced = false;
    await records.update(key, (raw) => {
      check?.();
      if (raw === null) return null;
      const matches =
        broken !== null
          ? raw === broken
          : matchesFailure(key, raw, id) || sameDraft(parseDraft(raw, id), expected);
      if (matches) return null;
      replaced = true;
    });
    return replaced;
  }
  async function copyText(key: string, current?: Draft) {
    if (current) return current.text;
    const raw = await records.get(key);
    if (raw == null) return;
    try {
      const d = JSON.parse(raw);
      if (typeof d?.text === "string") return d.text as string;
    } catch {
      // A damaged entry can still be copied for recovery.
    }
    return raw;
  }
  return { ...records, save, failed, discard, copyText };
}

export function parseDraft(raw: string | null, id: string): Draft | undefined {
  if (raw == null) return;
  const d = JSON.parse(raw);
  if (
    d?.id !== id ||
    typeof d.base !== "string" ||
    typeof d.text !== "string" ||
    (d.pending !== undefined && typeof d.pending !== "string")
  )
    throw Error("damaged_draft");
  return d;
}

export function draftConflicts(
  memory: Draft | undefined,
  stored: Draft | undefined,
  saved: string,
) {
  if (memory && stored?.text !== memory.text) return true;
  return !!stored && stored.base !== saved && stored.pending !== saved;
}

export function sameDraft(a?: Draft, b?: Draft) {
  return a?.id === b?.id && a?.text === b?.text && a?.base === b?.base && a?.pending === b?.pending;
}

export function acknowledgeDraft(raw: string | null, d: Draft, local: Draft | undefined) {
  const current = parseDraft(raw, d.id);
  // A different tab owns any later edit. Leave its pending marker for recovery.
  if (!sameDraft(current, local) || current?.base !== d.base || current.pending !== d.text) return;
  if (current.text === d.text) return null;
  return JSON.stringify({ id: d.id, base: d.text, text: current.text });
}
