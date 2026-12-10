// The TUI renderers, rendered with a theme that adds no colors (pi does not
// export its theme instance); initTheme sets up the Markdown theme.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { type CustomEntry, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import type { StoredCompaction } from "../extensions/percy/branch.ts";
import {
  renderCompactCall,
  renderCompactResult,
  renderIndex,
  renderNudge,
  renderRecord,
} from "../extensions/percy/render.ts";
import { IDLE_DONE, WORK_CONTINUES } from "../extensions/percy/tools.ts";
import { NUDGE_TYPE, type NudgeDetails } from "../extensions/percy/types.ts";

before(() => initTheme("dark"));

/** Numbers as the renderers format them, in this machine's locale. */
const n = (x: number) => x.toLocaleString();

const t = {
  fg: (_c: string, s: string) => s,
  bg: (_c: string, s: string) => s,
  bold: (s: string) => s,
} as unknown as Theme;

const renderedTokens: string[] = [];
const tokenTheme = {
  fg: (token: string, s: string) => {
    renderedTokens.push(`fg:${token}`);
    return s;
  },
  bg: (token: string, s: string) => {
    renderedTokens.push(`bg:${token}`);
    return s;
  },
  bold: (s: string) => s,
} as unknown as Theme;

const plain = (lines: string[]) =>
  lines
    // eslint-disable-next-line no-control-regex -- ANSI escape sequences
    .map((l) => l.replace(/\x1b\[[0-9;]*m|\x1b\]8;[^\x07]*\x07/g, "").trim())
    .filter(Boolean)
    .join("\n");

/** A left click at the top of a card. */
const LEFT_CLICK = {
  type: "click" as const,
  button: "left" as const,
  x: 1,
  y: 1,
  screenX: 1,
  screenY: 1,
  width: 200,
  height: 4,
  shift: false,
  alt: false,
  ctrl: false,
};

function entry<T>(customType: string, data: T): CustomEntry<T> {
  return { type: "custom", id: "e1", parentId: null, timestamp: new Date(0).toISOString(), customType, data };
}

const record: StoredCompaction = {
  squishes: [{ from: "a", to: "b", fromSeq: 5, toSeq: 9, summary: "Built the parser.\nTests pass." }],
  trims: [{ entry: "c", seq: 12, toolCallId: "t1" }],
  hiddenEntries: [],
  hiddenToolCallIds: [],
  tokensBefore: 120_000,
  tokensAfter: 80_000,
};

test("a compact call shows its action and counts, not its raw arguments", () => {
  const compact = plain(
    renderCompactCall(
      {
        action: "compact",
        collapse: [
          { from: "1357", to: "1419", note: "A long summary that must not appear in the tool row." },
          { from: "1422", to: "1429", note: "Another summary." },
        ],
        trim: ["1437", "1459"],
      },
      t,
    ).render(200),
  );
  assert.equal(compact, "compact in place 2 ranges, 2 tool outputs");
  assert.doesNotMatch(compact, /1357|summary/);
  const units = plain(
    renderCompactCall(
      { action: "compact", collapseUnits: [{ id: "u1", note: "A note." }], collapse: [], trim: ["1437"] },
      t,
    ).render(200),
  );
  assert.equal(units, "compact in place 1 unit, 1 tool output");
  assert.equal(plain(renderCompactCall({ action: "index" }, t).render(200)), "compact in place index");
  assert.equal(plain(renderCompactCall({ action: "compact" }, t).render(200)), "compact in place compact");
});

test("a failed compact result collapses validation details", () => {
  const output =
    "4 problems:\n- collapse 23164-23191: covers 23175, which can only be collapsed on its own\n- collapse 23193-23206: covers 23199, which can only be collapsed on its own\n- collapse 23208-23249: covers 23225, which can only be collapsed on its own\n- collapse 23414-23466: covers 23427, which can only be collapsed on its own\n\nNothing was compacted; fix only the reported problems and send the whole request again.";
  const problems = output.split("\n").filter((l) => l.startsWith("- "));
  const result = { content: [{ type: "text" as const, text: output }], details: { kind: "rejected", problems } };
  const collapsed = plain(renderCompactResult(result, { expanded: false, isPartial: false }, t, true).render(200));
  assert.match(collapsed, /^Nothing compacted: 4 problems \(.* to expand\)$/);
  assert.doesNotMatch(collapsed, /23164|fix only/);
  // Recorded before results had details, or an error pi made: no count.
  for (const details of [undefined, {}]) {
    const old = plain(
      renderCompactResult({ ...result, details }, { expanded: false, isPartial: false }, t, true).render(200),
    );
    assert.match(old, /^Nothing compacted \(.* to expand\)$/);
  }

  const expanded = plain(renderCompactResult(result, { expanded: true, isPartial: false }, t, true).render(200));
  assert.ok(expanded.includes("collapse 23164-23191"), expanded);
  assert.ok(expanded.includes("fix only the reported problems"), expanded);

  renderedTokens.length = 0;
  renderCompactResult(result, { expanded: false, isPartial: false }, tokenTheme, true).render(200);
  assert.ok(renderedTokens.includes("fg:warning"));
});

test("an index result collapses its table", () => {
  const output =
    '## Index\n\n```\nid  role  tokens  content\n1   user* 2       text "x"\n2   user* 2       text "y"\n```';
  const result = { content: [{ type: "text" as const, text: output }], details: { kind: "index", rows: 2 } };
  const collapsed = plain(renderCompactResult(result, { expanded: false, isPartial: false }, t, false).render(200));
  assert.match(collapsed, /^Index: 2 rows to compact \(.* to expand\)$/);
  assert.ok(
    plain(renderCompactResult(result, { expanded: true, isPartial: false }, t, false).render(200)).includes('text "x"'),
  );
  const empty = { ...result, details: { kind: "index", rows: 0 } };
  assert.match(
    plain(renderCompactResult(empty, { expanded: false, isPartial: false }, t, false).render(200)),
    /^Index: nothing to compact yet \(/,
  );
  // Recorded before results had details: no count.
  const old = { content: result.content };
  assert.match(
    plain(renderCompactResult(old, { expanded: false, isPartial: false }, t, false).render(200)),
    /^Index \(/,
  );
  assert.ok(
    plain(renderCompactResult(old, { expanded: true, isPartial: false }, t, false).render(200)).includes('text "x"'),
  );
});

test("a successful compact result shows its counts and sizes", () => {
  const text =
    "Compacted: 2 collapsed, 1 trimmed; history ~12000 -> ~3000 tokens (saved ~9000). 4 safe collapse units remain.";
  const details = { kind: "compacted", tokensBefore: 12000, tokensAfter: 3000, collapsed: 2, trimmed: 1 };
  assert.equal(
    plain(
      renderCompactResult(
        { content: [{ type: "text", text }], details },
        { expanded: false, isPartial: false },
        t,
        false,
      ).render(200),
    ),
    `Compacted: 2 ranges collapsed, 1 tool output trimmed; ~${n(12000)} → ~${n(3000)} tokens`,
  );
  // A compaction a nudge or the command asked for says which, without the
  // instruction to the model.
  assert.equal(
    plain(
      renderCompactResult(
        {
          content: [{ type: "text", text: `${text} (via: context nudge) ${WORK_CONTINUES}` }],
          details: { ...details, via: "context nudge" },
        },
        { expanded: false, isPartial: false },
        t,
        false,
      ).render(200),
    ),
    `Compacted: 2 ranges collapsed, 1 tool output trimmed; ~${n(12000)} → ~${n(3000)} tokens (via: context nudge)`,
  );
  // The idle compaction's instruction to the model is not shown.
  assert.equal(
    plain(
      renderCompactResult(
        {
          content: [{ type: "text", text: `${text} (via: idle session nudge) ${IDLE_DONE}` }],
          details: { ...details, via: "idle session nudge" },
        },
        { expanded: true, isPartial: false },
        t,
        false,
      ).render(200),
    ),
    `Compacted: 2 ranges collapsed, 1 tool output trimmed; ~${n(12000)} → ~${n(3000)} tokens (via: idle session nudge)`,
  );
  // Recorded before results had details: the text as it is.
  assert.equal(
    plain(
      renderCompactResult(
        { content: [{ type: "text", text }] },
        { expanded: false, isPartial: false },
        t,
        false,
      ).render(200),
    ),
    text,
  );
});

test("a compaction record, like pi's compaction message", () => {
  const collapsed = plain(renderRecord(entry("percy-compaction", record), false, t).render(200));
  assert.match(collapsed, new RegExp(`^\\[compaction\\]\\nCompacted from ${n(120_000)} tokens \\(.* to expand\\)$`));
  const expanded = plain(renderRecord(entry("percy-compaction", record), true, t).render(200));
  for (const want of [
    `Compacted from ${n(120_000)} tokens`,
    `Context now uses about ${n(80_000)} tokens: 1 range collapsed, 1 tool output trimmed.`,
    "Messages 5-9:",
    "Built the parser.",
    "Tests pass.",
    "Trimmed the output of message 12.",
  ]) {
    assert.ok(expanded.includes(want), `${want}\n${expanded}`);
  }
});

test("a compaction card expands with a left click, like pi's card", () => {
  const card = renderRecord(entry("percy-compaction", record), false, t);
  card.render(200); // Establish Box's mouse layout before dispatching the click.
  const result = card.handleMouse?.(LEFT_CLICK);
  assert.equal(result?.handled, true);
  assert.match(plain(card.render(200)), new RegExp(`Compacted from ${n(120_000)} tokens`));
  assert.match(plain(card.render(200)), /Context now uses about/);
});

test("an index card expands with a left click, like pi's card", () => {
  const card = renderIndex(entry("percy-index", { index: "## Index\n\nrows", rows: 3 }), false, t);
  assert.doesNotMatch(plain(card.render(200)), /rows$/m);
  const click = () => card.handleMouse?.(LEFT_CLICK);
  assert.equal(click()?.handled, true);
  assert.match(plain(card.render(200)), /^rows$/m);
  assert.equal(click()?.handled, true);
  assert.doesNotMatch(plain(card.render(200)), /^rows$/m);
});

test("a nudge card expands with a left click, like pi's card", () => {
  const nudge = {
    role: "custom" as const,
    customType: NUDGE_TYPE,
    content: [
      { type: "text" as const, text: "Context is 210k." },
      { type: "text" as const, text: "## Index\n\nrows" },
    ],
    display: true,
    details: { tokens: 205_000 },
    timestamp: 0,
  };
  const card = renderNudge(nudge, false, 1, t);
  assert.doesNotMatch(plain(card.render(200)), /Index/);
  const click = () => card.handleMouse?.(LEFT_CLICK);
  assert.equal(click()?.handled, true);
  assert.match(plain(card.render(200)), /Index/);
  // A second click collapses it again.
  assert.equal(click()?.handled, true);
  assert.doesNotMatch(plain(card.render(200)), /Index/);
});

test("nudges show their first line, and the index on expand", () => {
  const message = (content: string[], details?: NudgeDetails) => ({
    role: "custom" as const,
    customType: NUDGE_TYPE,
    content: content.map((text) => ({ type: "text" as const, text })),
    display: true,
    details,
    timestamp: 0,
  });
  const size = message(["Context is 210k.", "## Index\n\nrows"], { tokens: 205_000 });
  assert.match(
    plain(renderNudge(size, false, 1, t).render(200)),
    /^\[context\]\nContext is 210k: sent the agent the compaction index \(.* to expand\)$/,
  );
  assert.ok(plain(renderNudge(size, true, 1, t).render(200)).includes("Index"));
  // Recorded before context nudges stored their size.
  assert.match(
    plain(renderNudge(message(["Context is 210k.", "## Index"]), false, 1, t).render(200)),
    /^\[context\]\nContext nudge: sent the agent the compaction index \(/,
  );
  const idleText = ["[The conversation has been idle for 8 minutes. Compact ...]", "## Index"];
  assert.match(
    plain(renderNudge(message(idleText, { idle: true, minutes: 8 }), false, 1, t).render(200)),
    /^\[context\]\nIdle for 8 minutes: asked the agent to compact \(/,
  );
  // Recorded before idle nudges stored their minutes.
  assert.match(
    plain(renderNudge(message(idleText, { idle: true }), false, 1, t).render(200)),
    /^\[context\]\nIdle: asked the agent to compact \(/,
  );
});

test("the /percy:compact-debug index shows its row count", () => {
  const index =
    '## Index\n\nintro\n\n```\nid  role  tokens  content\n1   user* 2       text "x"\n2   user* 2       text "y"\n```\n';
  assert.match(
    plain(renderIndex(entry("percy-index", { index, rows: 2 }), false, t).render(200)),
    /^\[compaction index\]\n2 rows to compact \(/,
  );
  const empty = "## Index\n\n2 messages, ~3 tokens.\nAll of it is recent, so nothing can be compacted yet.\n";
  assert.match(
    plain(renderIndex(entry("percy-index", { index: empty, rows: 0 }), false, t).render(200)),
    /Nothing to compact yet/,
  );
  // Recorded before index entries stored their rows.
  assert.match(
    plain(renderIndex(entry("percy-index", { index }), false, t).render(200)),
    /^\[compaction index\]\nIndex \(/,
  );
});
