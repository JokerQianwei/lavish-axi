// The conversation transcript's two shapes: what a prompt becomes when it enters `session.chat`
// (`chatEntryForPrompt`), and how a stored entry is rendered for the chrome (`serializeChat`,
// `renderChatMarkdown`). Both live on the server because `chrome-client.js` is served as a raw
// file and cannot import modules - the same reason layout-warning display strings and share
// passwords are computed server-side. State keeps only text; `html` exists only on the wire, and
// only for agent entries: a reviewer's own words are never parsed.
// The agent Markdown renderer itself lives in `src/chat-markdown.js`.

import { renderChatMarkdown } from "./chat-markdown.js";

export { renderChatMarkdown };

// `session.chat` lives in state.json, which is rewritten wholesale on every store operation, so
// an entry keeps only what the chrome shows, plus the bounded per-submission identity the chrome
// uses to settle a queued note exactly once. Magnitude-style extras stay out. The array itself is
// also bounded: keep the newest suffix whose JSON fits in MAX_CHAT_STORED_BYTES, and move evicted
// user `prompt_id`s onto the compact ack list so settlement/dedup still holds.
const EXCERPT_MAX = 120;
const SELECTOR_MAX = 512;
const LABEL_MAX = 40;
export const PROMPT_ID_MAX = 128;
const PROMPT_ID_RE = /^[A-Za-z0-9_-]+$/;
export const MAX_CHAT_STORED_BYTES = 5_242_880;

// The chrome mints this at queue time and the server echoes it on the transcript entry. A value
// that cannot be a compact identity is dropped rather than stored: state.json is rewritten
// wholesale, and a crafted unbounded string would ride along forever.
export function normalizePromptId(value) {
  if (typeof value !== "string") return "";
  const id = value.trim();
  if (!id || id.length > PROMPT_ID_MAX || !PROMPT_ID_RE.test(id)) return "";
  return id;
}

function bound(value, max) {
  const text = String(value || "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

export const CHAT_QUOTE_TARGET_TYPE = "chat-quote";

/**
 * 校验客户端提交的引用；没有有效引用时返回 null，消息不带 target。
 * 只用 trim 判空，不修改选中的原文；截断只用于对话记录的摘录。
 */
export function normalizeChatQuoteTarget(target) {
  const quotes = (Array.isArray(target?.quotes) ? target.quotes : [])
    .filter(
      (quote) =>
        quote &&
        typeof quote === "object" &&
        (quote.from === "agent" || quote.from === "user") &&
        typeof quote.text === "string" &&
        quote.text.trim(),
    )
    .map((quote) => ({ from: quote.from, text: quote.text }));
  return quotes.length ? { type: CHAT_QUOTE_TARGET_TYPE, quotes } : null;
}

// 对话记录里显示的引用摘录。chrome-client.js 的 promptQuotes 用同一规则显示排队中的消息，
// 两处由 test/chrome-client-queue.test.js 固定为一致，消息送达前后显示不变。
function promptQuotes(prompt) {
  const target = prompt.target && typeof prompt.target === "object" ? prompt.target : null;
  if (target?.type !== CHAT_QUOTE_TARGET_TYPE || !Array.isArray(target.quotes)) return [];
  return target.quotes
    .map((quote) => ({ from: quote?.from === "agent" ? "agent" : "user", excerpt: bound(quote?.text, EXCERPT_MAX) }))
    .filter((quote) => quote.excerpt);
}

function withSelector(anchor, selector) {
  if (selector) anchor.selector = selector;
  return anchor;
}

// The anchor names what a note was attached to, in the annotation card's own words: the card
// said "Annotate <h2>", "Annotate text", "Annotate cell: ...", or "Annotate node: ...", so the
// transcript says `<h2>`, `text`, `cell`, `node`. A cell without a provable row or column label
// falls back to the element form rather than inventing a name, the rule the card follows too.
function promptAnchor(prompt, kind) {
  if (kind === "message") return null;
  const target = prompt.target && typeof prompt.target === "object" ? prompt.target : null;
  const selector = bound(prompt.selector, SELECTOR_MAX);
  if (kind === "whiteboard") {
    const index = Number(target?.diagramIndex);
    const excerpt = Number.isInteger(index) && index >= 0 ? "Diagram " + (index + 1) : prompt.text;
    return { kind: "whiteboard", label: "whiteboard", excerpt: bound(excerpt, EXCERPT_MAX) };
  }
  if (kind === "layout-warnings") {
    const count = Array.isArray(target?.warnings) ? target.warnings.length : 0;
    const excerpt = count > 0 ? count + (count === 1 ? " issue" : " issues") : prompt.text;
    return { kind: "layout", label: "layout", excerpt: bound(excerpt, EXCERPT_MAX) };
  }
  const type = String(target?.type || "");
  if (type === "text-range") {
    return withSelector(
      { kind: "text", label: "text", excerpt: bound(target.text || prompt.text, EXCERPT_MAX) },
      selector,
    );
  }
  if (type === "table-cell") {
    const semantic = [target.rowLabel, target.columnLabel]
      .map((value) => String(value || "").trim())
      .filter(Boolean)
      .join(" → ");
    if (semantic) return withSelector({ kind: "cell", label: "cell", excerpt: bound(semantic, EXCERPT_MAX) }, selector);
  }
  if (type === "mermaid-node") {
    return withSelector(
      { kind: "node", label: "node", excerpt: bound(target.label || prompt.text, EXCERPT_MAX) },
      selector,
    );
  }
  const tag = String(prompt.tag || "").trim();
  if (!tag) return null;
  return withSelector(
    { kind: "element", label: bound("<" + tag + ">", LABEL_MAX), excerpt: bound(prompt.text, EXCERPT_MAX) },
    selector,
  );
}

// What an accepted prompt becomes in `session.chat`. Every kind of prompt enters the transcript,
// so the conversation shows what the reviewer said and not only what the agent answered. Only the
// client-visible attachment fields are kept: the resolved path, mime, and size stay in the prompt.
// An accepted prompt keeps its identity even without message text, so the transcript remains
// the authoritative acknowledgement source after a lost response.
export function chatEntryForPrompt(prompt, at) {
  if (!prompt || typeof prompt !== "object") return null;
  const text = String(prompt.prompt || "");
  const attachments = Array.isArray(prompt.attachments)
    ? prompt.attachments
        .filter((attachment) => attachment && typeof attachment === "object" && attachment.id)
        .map((attachment) =>
          attachment.name
            ? { id: String(attachment.id), name: String(attachment.name) }
            : { id: String(attachment.id) },
        )
    : [];
  const tag = String(prompt.tag || "");
  const kind =
    tag === "message"
      ? "message"
      : tag === "whiteboard"
        ? "whiteboard"
        : tag === "layout-warnings"
          ? "layout-warnings"
          : "annotation";
  const promptId = normalizePromptId(prompt.prompt_id);
  const anchor = promptAnchor(prompt, kind);
  const quotes = promptQuotes(prompt);
  if (!text && attachments.length === 0 && !promptId && !anchor && quotes.length === 0) return null;
  const entry = { role: "user", kind, text, at: String(at || new Date().toISOString()) };
  if (promptId) entry.prompt_id = promptId;
  if (anchor) entry.anchor = anchor;
  if (quotes.length) entry.quotes = quotes;
  if (attachments.length) entry.attachments = attachments;
  return entry;
}

// The transcript as the chrome renders it. Agent entries carry their rendered `html`; user
// entries never do, and an entry stored before `kind` existed is a composer message.
export function serializeChat(chat) {
  if (!Array.isArray(chat)) return [];
  const serialized = [];
  for (const item of chat) {
    if (!item || typeof item !== "object") continue;
    const text = String(item.text || "");
    if (item.role === "agent") {
      serialized.push({ ...item, role: "agent", text, html: renderChatMarkdown(text) });
      continue;
    }
    const entry = {
      ...item,
      role: "user",
      text,
      kind: typeof item.kind === "string" && item.kind ? item.kind : "message",
    };
    delete entry.html;
    serialized.push(entry);
  }
  return serialized;
}

export function storedChatBytes(chat) {
  return Buffer.byteLength(JSON.stringify(Array.isArray(chat) ? chat : []), "utf8");
}

// Keep the newest suffix of `session.chat` whose JSON fits `maxBytes`.
export function boundStoredChat(chat, maxBytes = MAX_CHAT_STORED_BYTES) {
  const entries = Array.isArray(chat) ? chat.filter((entry) => entry && typeof entry === "object") : [];
  if (entries.length === 0) return { chat: [], evicted: [] };
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_CHAT_STORED_BYTES;
  let storedBytes = 2;
  let cut = entries.length;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const serialized = JSON.stringify(entries[index]);
    const entryBytes = Buffer.byteLength(serialized === undefined ? "null" : serialized, "utf8");
    const nextBytes = storedBytes + entryBytes + (cut < entries.length ? 1 : 0);
    if (nextBytes > limit) break;
    storedBytes = nextBytes;
    cut = index;
  }
  return { chat: entries.slice(cut), evicted: entries.slice(0, cut) };
}

export function serializeChatAckIds(ids) {
  const ackIds = [];
  const seen = new Set();
  for (const value of Array.isArray(ids) ? ids : []) {
    const id = normalizePromptId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ackIds.push(id);
  }
  return ackIds;
}

export function collectChatAckIds(evicted, existing = []) {
  const ackIds = serializeChatAckIds(existing);
  const seen = new Set(ackIds);
  for (const entry of Array.isArray(evicted) ? evicted : []) {
    const id = normalizePromptId(entry?.prompt_id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ackIds.push(id);
  }
  return ackIds;
}

export function serializeChatSync(session) {
  const revision = Number(session?.chat_revision);
  return {
    chat: serializeChat(session?.chat || []),
    ack_ids: serializeChatAckIds(session?.chat_ack_ids),
    chat_revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
  };
}

// Delivery acks (docs/delivery-acks.md). Seen, Working, and Done are stamps on the user entry the
// reviewer is looking at, each set from a fact the server records anyway: a poll took the batch, the
// artifact changed afterwards, an agent reply arrived. Every helper is pure over the chat array and
// returns whether it changed anything, so the store can skip the state.json rewrite when a reload or
// reply finds nothing to stamp. Stamps are DELETED on revert, never nulled: a restored entry has to be
// byte-for-byte what it was before the take, which the restore tests assert.
// Only entries written since receipts existed take part. A transcript from before carries user
// entries no take ever stamped, and the positional rule would read them as "this batch": the first
// poll after an upgrade would mark months-old notes Seen today and the next reply would mark them
// Done. `readState` marks those `receipt: "none"` once, before any new code touches the session.
export const RECEIPT_NONE = "none";

function isUserEntry(entry) {
  return Boolean(entry) && typeof entry === "object" && entry.role === "user" && entry.receipt !== RECEIPT_NONE;
}

export function markPreReceipt(chat) {
  let changed = false;
  for (const entry of Array.isArray(chat) ? chat : []) {
    if (!entry || typeof entry !== "object" || entry.role !== "user" || entry.receipt === RECEIPT_NONE) continue;
    entry.receipt = RECEIPT_NONE;
    changed = true;
  }
  return changed;
}

// `takeFeedback` drains every pending prompt under the store lock, so the undelivered user entries
// at that moment are exactly the batch being handed over - no id matching needed (the stored prompts
// lost their `prompt_id` at queue time). `seq` ties the stamps to one take so a restore can undo it.
export function stampDelivered(chat, seq, at) {
  let changed = false;
  for (const entry of Array.isArray(chat) ? chat : []) {
    if (!isUserEntry(entry) || entry.delivered_at) continue;
    entry.delivered_at = String(at);
    entry.delivered_seq = seq;
    changed = true;
  }
  return changed;
}

// Undo one take's stamps. A note queued after that take carries no stamp and is left alone; it is
// delivered, and stamped, by the next take along with the restored ones. Working and Done stamps that
// landed on the batch in the window are dropped too: nothing reached an agent.
export function unstampDelivery(chat, seq) {
  let changed = false;
  for (const entry of Array.isArray(chat) ? chat : []) {
    if (!isUserEntry(entry) || entry.delivered_seq !== seq) continue;
    delete entry.delivered_at;
    delete entry.delivered_seq;
    delete entry.working_at;
    delete entry.done_at;
    changed = true;
  }
  return changed;
}

// Working and Done are evidence about the current review round only. `closedSeq` is the last take
// of the rounds that ended before the session was reopened; a note such a round left at Seen stays
// there, because an edit or reply in a later round is about that round's notes, not this one.
function isOpenDelivery(entry, closedSeq) {
  return isUserEntry(entry) && Boolean(entry.delivered_at) && !entry.done_at && entry.delivered_seq > closedSeq;
}

// The artifact changed after a delivery: the agent is working on what it was handed. Only the first
// change after delivery is evidence; later saves add nothing. An entry already answered stays Done.
export function stampWorking(chat, at, closedSeq = 0) {
  let changed = false;
  for (const entry of Array.isArray(chat) ? chat : []) {
    if (!isOpenDelivery(entry, closedSeq) || entry.working_at) continue;
    entry.working_at = String(at);
    changed = true;
  }
  return changed;
}

// An agent reply answers everything the agent has seen this round. An entry that was sent but never
// delivered is not done - the agent has not read it - and stays for the next poll.
export function stampDone(chat, at, closedSeq = 0) {
  let changed = false;
  for (const entry of Array.isArray(chat) ? chat : []) {
    if (!isOpenDelivery(entry, closedSeq)) continue;
    entry.done_at = String(at);
    changed = true;
  }
  return changed;
}
