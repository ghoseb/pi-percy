// The bridge between a pi session branch and the core view: message numbers,
// stored compaction records, and the session entries that realize a
// compaction.
import type {
  CustomEntry,
  CustomMessageEntry,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { noteText, onlyText } from "./messages.ts";
import { hideItems, safeCompactionEvidence } from "./view.ts";
import {
  COMPACT_REQUEST,
  type Compaction,
  type CompactTrigger,
  type Edit,
  type Item,
  type NudgeDetails,
  NUDGE_TYPE,
} from "./types.ts";

/** The view of ctx's current branch. */
export function currentView(ctx: ExtensionContext): BranchView {
  const sm = ctx.sessionManager;
  return branchView(sm.getBranch(), sm.buildSessionProjection());
}

/** customType of the custom entry that records a compaction. */
export const RECORD_TYPE = "percy-compaction";

/** Reports whether e records a compaction. */
export function isRecordEntry(e: SessionEntry): e is CustomEntry<StoredCompaction> {
  return e.type === "custom" && e.customType === RECORD_TYPE;
}

/**
 * What asked for a compaction made now: a nudge since the last user message
 * or final reply, else that user message if it came from
 * /percy:compact-in-place. An idle run can also hold a context nudge; the idle
 * nudge started it. A final reply ends the work a nudge before it asked for:
 * runs that messages from other extensions start have no user message, and
 * an idle nudge from hours before must not claim their compactions.
 * Undefined when nothing asked: the agent compacted on its own or because the
 * user asked in their own words, which stay visible.
 */
export function compactionTrigger(branch: readonly SessionEntry[]): CompactTrigger | undefined {
  let contextNudge = false;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (isNudgeEntry(e, "idle")) return "idle session nudge";
    if (isNudgeEntry(e, "context")) contextNudge = true;
    if (isFinalReply(e)) break;
    if (e.type === "message" && e.message.role === "user") {
      if (contextNudge) return "context nudge";
      return onlyText(e.message)?.startsWith(COMPACT_REQUEST) ? "user command" : undefined;
    }
  }
  return contextNudge ? "context nudge" : undefined;
}

/** Reports whether e is a response that ended its run: it called no tools. */
function isFinalReply(e: SessionEntry): boolean {
  if (e.type !== "message" || e.message.role !== "assistant") return false;
  const m = e.message;
  return (m.stopReason === "stop" || m.stopReason === "length") && !m.content.some((c) => c.type === "toolCall");
}

/**
 * Reports whether e is a nudge of the given kind, or of either kind when none
 * is given. An idle nudge says so in its details.
 */
export function isNudgeEntry(e: SessionEntry, kind?: "context" | "idle"): e is CustomMessageEntry<NudgeDetails> {
  if (e.type !== "custom_message" || e.customType !== NUDGE_TYPE) return false;
  const idle = (e.details as NudgeDetails)?.idle === true;
  return kind === undefined || idle === (kind === "idle");
}

/**
 * A compaction as stored in a custom entry: by entry id. Message numbers
 * (seq) and sizes are kept for display; numbers are stable branch positions.
 */
export interface StoredCompaction {
  squishes: { from: string; to: string; fromSeq: number; toSeq: number; summary: string; seeAlso?: string[] }[];
  trims: { entry: string; seq: number; toolCallId: string }[];
  hiddenEntries: string[];
  hiddenToolCallIds: string[];
  tokensBefore: number;
  tokensAfter: number;
}

/** The model's view of a branch, with the numbering that names its messages. */
export interface BranchView {
  items: Item[];
  /** Branch positions of system messages that must retain a non-assistant predecessor. */
  systemBoundaries: readonly number[];
  /**
   * Message number of each entry on the branch: its 1-based position, not
   * counting label entries. pi's fork and clone drop labels from the path
   * they copy (re-adding them at its end) and keep every other entry and its
   * id, so the numbers survive them.
   */
  seqOf: ReadonlyMap<string, number>;
  /** Entry on the branch by message number. */
  entryAt: (seq: number) => SessionEntry | undefined;
  /** How many numbered entries the branch has. */
  count: number;
  /** The squishes of the compaction recorded as entry seq. */
  recordAt: (seq: number) => StoredCompaction | undefined;
  /** Timestamps (ms) of the stale nudges left out of items (see staleNudgeSeqs), to drop them from requests too. */
  staleNudgeTimes: ReadonlySet<number>;
}

/**
 * Builds the view of a branch from pi's projection of it (context edits
 * applied). Messages carrying a recorded note are marked as notes spanning the
 * range they replaced. System messages are left out: they are not compactable.
 */
export function branchView(branch: readonly SessionEntry[], projection: SessionProjection): BranchView {
  const seqOf = new Map<string, number>();
  const numbered = branch.filter((e) => e.type !== "label");
  numbered.forEach((e, i) => seqOf.set(e.id, i + 1));
  const seq = (id: string): number => {
    const n = seqOf.get(id);
    if (n === undefined) throw new Error(`entry ${id} is not on the branch`);
    return n;
  };

  // The latest note recorded for each carrier, with the number of its record
  // among the compactions on the branch.
  const notes = new Map<
    string,
    { from: number; to: number; id: string; summary: string; seeAlso: string[]; record: number }
  >();
  const records = new Map<number, StoredCompaction>();
  numbered.forEach((e, i) => {
    if (!isRecordEntry(e)) return;
    const record = e.data!;
    records.set(i + 1, record);
    record.squishes.forEach((s, n) => {
      notes.set(s.from, {
        from: seq(s.from),
        to: seq(s.to),
        id: `s${i + 1}.${n}`,
        summary: s.summary,
        seeAlso: s.seeAlso ?? [],
        record: records.size,
      });
    });
  });

  const items: Item[] = [];
  const systemBoundaries: number[] = [];
  for (const { sourceEntry, messages } of projection.entries) {
    for (const message of messages) {
      if (message.role === "system") {
        systemBoundaries.push(seq(sourceEntry.id));
        continue;
      }
      const note = notes.get(sourceEntry.id);
      // The carrier shows the note while its edit is in effect.
      if (note && onlyText(message) === noteText(note.from, note.to, note.summary, note.seeAlso)) {
        const age = records.size - note.record;
        items.push({ from: note.from, to: note.to, note: { id: note.id, summary: note.summary, age }, message });
      } else {
        const n = seq(sourceEntry.id);
        const summarizes = summarizedBy(sourceEntry, seqOf);
        items.push(summarizes ? { from: n, to: n, message, summarizes } : { from: n, to: n, message });
      }
    }
  }
  const stale = staleNudgeSeqs(numbered, items, systemBoundaries);
  return {
    items: stale.length === 0 ? items : hideItems(items, stale, []),
    systemBoundaries,
    staleNudgeTimes: new Set(stale.map((n) => Date.parse(numbered[n - 1]!.timestamp))),
    seqOf,
    count: numbered.length,
    entryAt: (n) => numbered[n - 1],
    recordAt: (n) => records.get(n),
  };
}

/**
 * Reports whether pi's latest compaction on branch kept a nudge from before
 * it: a cheap check before building the view (see staleNudgeSeqs).
 */
export function mayHaveStaleNudges(branch: readonly SessionEntry[]): boolean {
  const c = branch.findLastIndex((e) => e.type === "compaction");
  if (c < 0) return false;
  const entry = branch[c]!;
  const kept = entry.type === "compaction" ? branch.findIndex((e) => e.id === entry.firstKeptEntryId) : -1;
  return kept >= 0 && branch.slice(kept, c).some((e) => isNudgeEntry(e));
}

/**
 * The nudges that pi's own compaction made stale: those in context that come
 * before its latest compaction entry, which pi kept because they were recent.
 * A nudge's index names the history it was built from, which pi's summary
 * has since replaced, so its ids are wrong. A nudge stays when leaving it out
 * would put a system message between assistant messages.
 */
function staleNudgeSeqs(
  numbered: readonly SessionEntry[],
  items: readonly Item[],
  systemBoundaries: readonly number[],
): number[] {
  if (!mayHaveStaleNudges(numbered)) return [];
  const compaction = numbered.findLastIndex((e) => e.type === "compaction") + 1;
  const seqs = items.filter((it) => !it.note && it.from < compaction && isNudgeEntry(numbered[it.from - 1]!));
  if (seqs.length === 0) return [];
  return safeCompactionEvidence(items, { seqs: seqs.map((it) => it.from), toolCallIds: [] }, systemBoundaries).seqs;
}

/**
 * The messages pi's own compaction entry replaced with its summary: every
 * message before the first one it kept. Earlier pi summaries are folded into
 * the later one, so the range starts at 1.
 */
function summarizedBy(entry: SessionEntry, seqOf: ReadonlyMap<string, number>) {
  if (entry.type !== "compaction") return undefined;
  const firstKept = seqOf.get(entry.firstKeptEntryId);
  return firstKept !== undefined && firstKept > 1 ? { from: 1, to: firstKept - 1 } : undefined;
}

/**
 * The compaction that a /tree jump to targetId would split: the target is its
 * record or one of its context edits before the last. A compaction is one
 * change, so a branch holds all of its edits or none of them. Returns the
 * entry before its record and its last edit, the places to jump to instead.
 * entries are the session's, from any branch.
 */
export function compactionSplitBy(
  entries: readonly SessionEntry[],
  targetId: string,
): { before: string | null; last: string } | undefined {
  const byId = new Map(entries.map((e) => [e.id, e]));
  // pi appends a compaction's record and edits as one chain.
  const nextEdit = new Map<string, string>();
  for (const e of entries) {
    if (e.type === "context_edit" && e.parentId !== null && !nextEdit.has(e.parentId)) nextEdit.set(e.parentId, e.id);
  }
  let record = byId.get(targetId);
  while (record?.type === "context_edit") record = record.parentId === null ? undefined : byId.get(record.parentId);
  if (!record || !isRecordEntry(record) || !nextEdit.has(targetId)) return undefined;
  let last = targetId;
  for (let next = nextEdit.get(last); next !== undefined; next = nextEdit.get(last)) last = next;
  return { before: record.parentId, last };
}

/**
 * The session entries that realize a compaction of view: its record, then its
 * context edits. They are appended at the next turn boundary.
 */
export function compactionDrafts(
  view: BranchView,
  compaction: Compaction,
  edits: readonly Edit[],
  sizes: { tokensBefore: number; tokensAfter: number },
): SessionBoundaryDraft[] {
  const id = (n: number): string => {
    const e = view.entryAt(n);
    if (!e) throw new Error(`no entry for message ${n}`);
    return e.id;
  };
  const stored: StoredCompaction = {
    squishes: compaction.squishes.map((s) => ({
      from: id(s.from),
      to: id(s.to),
      fromSeq: s.from,
      toSeq: s.to,
      summary: s.summary,
      ...(s.seeAlso === undefined ? {} : { seeAlso: s.seeAlso }),
    })),
    trims: compaction.trims.map((t) => ({ entry: id(t.seq), seq: t.seq, toolCallId: t.toolCallId })),
    hiddenEntries: compaction.hiddenSeqs.map(id),
    hiddenToolCallIds: compaction.hiddenToolCallIds,
    ...sizes,
  };
  return [
    { type: "custom", customType: RECORD_TYPE, data: stored },
    ...edits.map((e): SessionBoundaryDraft => ({
      type: "context_edit",
      targetId: id(e.seq),
      replacement: e.replacement,
    })),
  ];
}
