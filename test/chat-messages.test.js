import assert from "node:assert/strict";
import test from "node:test";

import {
  boundStoredChat,
  chatEntryForPrompt,
  collectChatAckIds,
  markPreReceipt,
  MAX_CHAT_STORED_BYTES,
  RECEIPT_NONE,
  serializeChat,
  stampDelivered,
  stampDone,
  stampWorking,
  storedChatBytes,
  unstampDelivery,
} from "../src/chat-messages.js";

// What a prompt becomes when it enters the conversation. Only the fields the chrome shows are
// kept, bounded, because `session.chat` lives in state.json, which is rewritten wholesale on
// every store operation.

const at = "2026-09-15T12:00:00.000Z";

test("a composer message becomes a user entry with no anchor", () => {
  assert.deepEqual(
    chatEntryForPrompt(
      { uid: "", prompt: "Keep the table", selector: "", tag: "message", text: "Freeform message" },
      at,
    ),
    {
      role: "user",
      kind: "message",
      text: "Keep the table",
      at,
    },
  );
});

test("a prompt identity is copied onto the transcript entry and a malformed identity is dropped", () => {
  const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  assert.equal(
    chatEntryForPrompt(
      { uid: "", prompt: "Keep the table", selector: "", tag: "message", text: "Freeform message", prompt_id: id },
      at,
    ).prompt_id,
    id,
  );
  assert.equal(
    chatEntryForPrompt(
      {
        uid: "",
        prompt: "Keep the table",
        selector: "",
        tag: "message",
        text: "Freeform message",
        prompt_id: "not a valid id because of spaces",
      },
      at,
    ).prompt_id,
    undefined,
  );
});

test("an element note anchors to its tag and text in the annotation card's words", () => {
  assert.deepEqual(
    chatEntryForPrompt(
      { uid: "1", prompt: "Rename this", selector: "h2#phase-1", tag: "h2", text: "Phase 1: Inventory" },
      at,
    ),
    {
      role: "user",
      kind: "annotation",
      text: "Rename this",
      at,
      anchor: { kind: "element", label: "<h2>", excerpt: "Phase 1: Inventory", selector: "h2#phase-1" },
    },
  );
});

test("a text selection anchors to the selected words", () => {
  const entry = chatEntryForPrompt(
    {
      uid: "",
      prompt: "Say design system",
      selector: "main > p",
      tag: "text",
      text: "marketing site",
      target: { type: "text-range", text: "marketing site", selector: "main > p", start: {}, end: {} },
    },
    at,
  );
  assert.deepEqual(entry.anchor, { kind: "text", label: "text", excerpt: "marketing site", selector: "main > p" });
});

test("a table cell anchors to its row and column when both are provable, else to the element", () => {
  const cell = { uid: "3", prompt: "Downgrade", selector: "td", tag: "td", text: "Annotation card" };
  assert.deepEqual(
    chatEntryForPrompt(
      { ...cell, target: { type: "table-cell", rowLabel: "Annotation card", columnLabel: "Risk" } },
      at,
    ).anchor,
    { kind: "cell", label: "cell", excerpt: "Annotation card → Risk", selector: "td" },
  );
  assert.deepEqual(chatEntryForPrompt({ ...cell, target: { type: "table-cell" } }, at).anchor, {
    kind: "element",
    label: "<td>",
    excerpt: "Annotation card",
    selector: "td",
  });
});

test("a diagram node anchors to its label", () => {
  const entry = chatEntryForPrompt(
    {
      uid: "",
      prompt: "Earlier",
      selector: "svg g.node",
      tag: "mermaid-node",
      text: "Classify",
      target: { type: "mermaid-node", diagramId: "d1", nodeId: "n1", label: "Classify checks", selector: "svg g.node" },
    },
    at,
  );
  assert.deepEqual(entry.anchor, { kind: "node", label: "node", excerpt: "Classify checks", selector: "svg g.node" });
});

test("whiteboard and layout batches anchor to the diagram and the issue count", () => {
  const whiteboard = chatEntryForPrompt(
    {
      uid: "",
      prompt: "Whiteboard edits...",
      selector: "",
      tag: "whiteboard",
      text: "Whiteboard: diagram 2",
      target: { type: "excalidraw-scene", diagramIndex: 1 },
    },
    at,
  );
  assert.equal(whiteboard.kind, "whiteboard");
  assert.deepEqual(whiteboard.anchor, { kind: "whiteboard", label: "whiteboard", excerpt: "Diagram 2" });

  const layout = chatEntryForPrompt(
    {
      uid: "",
      prompt: "Fix these 2 layout issues...",
      selector: "",
      tag: "layout-warnings",
      text: "2 layout issues",
      target: { type: "layout-warnings", warnings: [{ id: "a" }, { id: "b" }] },
    },
    at,
  );
  assert.equal(layout.kind, "layout-warnings");
  assert.deepEqual(layout.anchor, { kind: "layout", label: "layout", excerpt: "2 issues" });
  assert.equal(
    chatEntryForPrompt(
      { ...layout, prompt: "x", tag: "layout-warnings", target: { type: "layout-warnings", warnings: [{ id: "a" }] } },
      at,
    ).anchor.excerpt,
    "1 issue",
  );
});

test("anchor fields are bounded and attachments keep only their id and name", () => {
  const entry = chatEntryForPrompt(
    {
      uid: "",
      prompt: "note",
      selector: "s".repeat(600),
      tag: "x".repeat(60),
      text: "t".repeat(200),
      attachments: [
        { id: "a".repeat(64) + ".png", name: "shot.png", path: "/secret/path", mime: "image/png", bytes: 9 },
      ],
    },
    at,
  );
  assert.equal(entry.anchor.excerpt.length, 120);
  assert.ok(entry.anchor.excerpt.endsWith("…"));
  assert.equal(entry.anchor.selector.length, 512);
  assert.equal(entry.anchor.label.length, 40);
  assert.deepEqual(entry.attachments, [{ id: "a".repeat(64) + ".png", name: "shot.png" }]);
});

test("an unidentified empty message makes no entry, but accepted anchor-only and image-only prompts do", () => {
  assert.equal(chatEntryForPrompt({ uid: "", prompt: "", selector: "", tag: "message", text: "" }, at), null);
  const anchorOnly = chatEntryForPrompt(
    {
      uid: "",
      prompt: "",
      selector: "p#summary",
      tag: "text",
      text: "",
      target: { type: "text-range", text: "selected words" },
      prompt_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    },
    at,
  );
  assert.equal(anchorOnly.text, "");
  assert.equal(anchorOnly.prompt_id, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  assert.deepEqual(anchorOnly.anchor, {
    kind: "text",
    label: "text",
    excerpt: "selected words",
    selector: "p#summary",
  });
  const imageOnly = chatEntryForPrompt(
    { uid: "", prompt: "", selector: "", tag: "message", text: "", attachments: [{ id: "b".repeat(64) + ".png" }] },
    at,
  );
  assert.equal(imageOnly.text, "");
  assert.deepEqual(imageOnly.attachments, [{ id: "b".repeat(64) + ".png" }]);
});

// The chrome cannot import this module, so the transcript it renders is computed here: agent
// entries carry their rendered `html`, user entries never do.

test("serializeChat renders agent entries and passes user entries through as text", () => {
  const chat = [
    { role: "agent", text: "Done.\n\n- one\n- two", at },
    {
      role: "user",
      kind: "annotation",
      text: "<b>note</b>",
      at,
      prompt_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      anchor: { kind: "element", label: "<h2>", excerpt: "x", selector: "h2" },
    },
    { role: "user", text: "legacy message" },
  ];
  assert.deepEqual(serializeChat(chat), [
    { role: "agent", text: "Done.\n\n- one\n- two", at, html: "<p>Done.</p>\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>" },
    {
      role: "user",
      kind: "annotation",
      text: "<b>note</b>",
      at,
      prompt_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      anchor: { kind: "element", label: "<h2>", excerpt: "x", selector: "h2" },
    },
    { role: "user", kind: "message", text: "legacy message" },
  ]);
  assert.deepEqual(serializeChat(undefined), []);
});

test("MAX_CHAT_STORED_BYTES is 5 MiB of stored transcript JSON", () => {
  assert.equal(MAX_CHAT_STORED_BYTES, 5_242_880);
});

test("boundStoredChat drops the oldest entries until the stored JSON fits", () => {
  const chat = [
    { role: "user", text: "a".repeat(80), at: "1", prompt_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" },
    { role: "user", text: "b".repeat(80), at: "2", prompt_id: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" },
    { role: "agent", text: "c".repeat(80), at: "3" },
  ];
  const maxBytes = storedChatBytes(chat.slice(1));
  const { chat: kept, evicted } = boundStoredChat(chat, maxBytes);
  assert.deepEqual(kept, chat.slice(1));
  assert.deepEqual(evicted, [chat[0]]);
  assert.ok(storedChatBytes(kept) <= maxBytes);
  assert.deepEqual(collectChatAckIds(evicted), ["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"]);
});

test("boundStoredChat never lets a single oversize entry exceed the hard cap", () => {
  const huge = { role: "agent", text: "x".repeat(1000), at: "1" };
  const { chat, evicted } = boundStoredChat([huge], 50);
  assert.deepEqual(chat, []);
  assert.deepEqual(evicted, [huge]);
  assert.ok(storedChatBytes(chat) <= 50);
});

// Delivery-ack stamps (docs/delivery-acks.md) are pure over the chat array.

/** @returns {Record<string, any>} */
function userEntry(text, extra = {}) {
  return { role: "user", kind: "message", text, at, ...extra };
}

test("delivery stamps mark only undelivered user entries and tie them to one take", () => {
  const chat = [userEntry("A"), { role: "agent", text: "hi", at }, userEntry("B")];
  assert.equal(stampDelivered(chat, 3, "2026-09-15T12:01:00.000Z"), true);
  assert.deepEqual(chat[0], userEntry("A", { delivered_at: "2026-09-15T12:01:00.000Z", delivered_seq: 3 }));
  assert.deepEqual(chat[1], { role: "agent", text: "hi", at });
  assert.equal(chat[2].delivered_seq, 3);
  assert.equal(stampDelivered(chat, 4, "2026-09-15T12:02:00.000Z"), false, "nothing left to stamp");
  assert.equal(chat[0].delivered_seq, 3);
});

test("unstamping a take deletes that take's stamps and leaves other takes and unsent entries intact", () => {
  const chat = [
    userEntry("A", { delivered_at: at, delivered_seq: 1, working_at: at, done_at: at }),
    userEntry("B", { delivered_at: at, delivered_seq: 2, working_at: at }),
    userEntry("C"),
  ];
  assert.equal(unstampDelivery(chat, 2), true);
  assert.deepEqual(chat[1], userEntry("B"));
  assert.equal(chat[0].delivered_seq, 1);
  assert.deepEqual(chat[2], userEntry("C"));
  assert.equal(unstampDelivery(chat, 9), false);
});

test("working and done stamp delivered entries once and never an undelivered one", () => {
  const chat = [userEntry("A", { delivered_at: at, delivered_seq: 1 }), userEntry("B")];
  assert.equal(stampWorking(chat, "2026-09-15T12:03:00.000Z"), true);
  assert.equal(chat[0].working_at, "2026-09-15T12:03:00.000Z");
  assert.equal("working_at" in chat[1], false);
  assert.equal(stampWorking(chat, "2026-09-15T12:04:00.000Z"), false);
  assert.equal(chat[0].working_at, "2026-09-15T12:03:00.000Z");

  assert.equal(stampDone(chat, "2026-09-15T12:05:00.000Z"), true);
  assert.equal(chat[0].done_at, "2026-09-15T12:05:00.000Z");
  assert.equal("done_at" in chat[1], false);
  assert.equal(stampDone(chat, "2026-09-15T12:06:00.000Z"), false);
  assert.equal(stampWorking(chat, "2026-09-15T12:07:00.000Z"), false, "a done entry is not re-marked working");
});

test("serializeChat carries the delivery stamps to the chrome", () => {
  const [entry] = serializeChat([
    userEntry("A", { delivered_at: "d", delivered_seq: 1, working_at: "w", done_at: "x" }),
  ]);
  assert.equal(entry.delivered_at, "d");
  assert.equal(entry.working_at, "w");
  assert.equal(entry.done_at, "x");
});

test("pre-receipt entries are marked once and excluded from every stamp", () => {
  const chat = [userEntry("Old"), { role: "agent", text: "ok", at }, userEntry("Also old")];
  assert.equal(markPreReceipt(chat), true);
  assert.equal(chat[0].receipt, RECEIPT_NONE);
  assert.equal("receipt" in chat[1], false);
  assert.equal(markPreReceipt(chat), false, "idempotent");
  chat.push(userEntry("New"));
  assert.equal(stampDelivered(chat, 1, at), true);
  assert.equal("delivered_at" in chat[0], false);
  assert.equal(chat[3].delivered_seq, 1);
  assert.equal(stampWorking(chat, at), true);
  assert.equal(stampDone(chat, at), true);
  assert.deepEqual(chat[0], userEntry("Old", { receipt: RECEIPT_NONE }));
});
