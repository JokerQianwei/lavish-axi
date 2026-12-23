// 对话栏里 Agent 回复的 Markdown 渲染：标准 CommonMark + GFM（markdown-it），
// 加一层对话场景策略：原始 HTML 一律转义；http(s) 链接新标签打开；
// file:// 链接不导航、改写成可点击复制的文件徽章；图片保持原文；代码块带语言与复制按钮；
// 其余协议（javascript:/data:/相对路径等）不放行成链接，保持原文。
// 输出只由这个模块产生，chrome 里只把 Agent 条目的这段 html 写进 DOM。

import MarkdownIt from "markdown-it";
import markdownItCjkFriendly from "markdown-it-cjk-friendly";

const escapeHtml = MarkdownIt().utils.escapeHtml;
const escapeAttr = escapeHtml;

// 只放行 http(s) 与 file://。javascript:/data:/vbscript: 以及相对路径在 link、image、
// autolink、linkify 里都进不了链接 token，按原文输出，杜绝可点击的危险协议。
// 目标长度设上限：超长 URL 不生成 href，直接保留文本，避免异常输入撑大输出。
const ALLOWED_DESTINATION = /^(?:https?:\/\/|file:\/\/)/i;
const MAX_DESTINATION_LENGTH = 2048;

function attrValue(token, name) {
  return token.attrGet(name) || "";
}

function skipSpaces(text, pos, max) {
  while (pos < max) {
    const code = text.charCodeAt(pos);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a) break;
    pos += 1;
  }
  return pos;
}

// 原版 image 规则会把 `![alt](url)` 变成 <img>：对话栏里不让 Agent 的回复触发外部资源加载，
// 所以保留整段原始 Markdown 文本，整段转义后原样渲染。
function keepImageLiteral(state, silent) {
  const src = state.src;
  const start = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(start) !== 0x21 || src.charCodeAt(start + 1) !== 0x5b) return false;
  const labelEnd = state.md.helpers.parseLinkLabel(state, start + 1, false);
  if (labelEnd < 0) return false;
  let pos = labelEnd + 1;
  if (pos < max && src.charCodeAt(pos) === 0x28) {
    let cursor = skipSpaces(src, pos + 1, max);
    if (cursor >= max) return false;
    const destination = state.md.helpers.parseLinkDestination(src, cursor, max);
    if (destination.ok) cursor = destination.pos;
    const titleStart = cursor;
    cursor = skipSpaces(src, cursor, max);
    if (cursor < max && titleStart !== cursor) {
      const title = state.md.helpers.parseLinkTitle(src, cursor, max);
      if (title.ok) cursor = skipSpaces(src, title.pos, max);
    }
    if (cursor >= max || src.charCodeAt(cursor) !== 0x29) return false;
    pos = cursor + 1;
  } else if (pos < max && src.charCodeAt(pos) === 0x5b) {
    const close = src.indexOf("]", pos + 1);
    if (close === -1 || src.slice(pos + 1, close).includes("\n")) return false;
    pos = close + 1;
  }
  state.pos = pos;
  if (!silent) {
    const token = state.push("chat_image_literal", "", 0);
    token.content = src.slice(start, pos);
  }
  return true;
}

// `file:///.../lure_asset_api.go#L658` → `lure_asset_api.go:L658`；路径只留最后一段，不撑宽侧栏。
function fileBadgeName(href) {
  let pathname = href;
  let fragment = "";
  const hashIndex = href.indexOf("#");
  if (hashIndex !== -1) {
    pathname = href.slice(0, hashIndex);
    fragment = href.slice(hashIndex + 1);
  }
  let rawPath = pathname.replace(/^file:\/\//i, "");
  try {
    rawPath = decodeURIComponent(rawPath);
  } catch {
    // 非法百分号转义就保留原样。
  }
  const segments = rawPath.split("/").filter(Boolean);
  const base = segments[segments.length - 1] || rawPath || href;
  if (!fragment) return base;
  if (/^l\d+(?:-l?\d+)?$/i.test(fragment)) return base + ":" + fragment.toUpperCase();
  return base + "#" + fragment;
}

function innerText(tokens) {
  return tokens
    .map((token) => (token.type === "text" || token.type === "code_inline" ? token.content : ""))
    .join("")
    .trim();
}

function normalizeLabel(value) {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^file:\/\//i, "")
    .toLowerCase();
}

function fileRefToken(state, href) {
  const token = new state.Token("chat_file_ref", "", 0);
  token.attrs = [
    ["title", href],
    ["data-copy", href],
    ["data-name", fileBadgeName(href)],
  ];
  return token;
}

// 链接内部可能被自动链接（linkify/autolink）再插入一层 link token，而 HTML 不允许 <a> 嵌套：
// 去掉内层链接标记，保留其中的文字与强调。
function stripNestedLinks(tokens) {
  return tokens.filter((token) => token.type !== "link_open" && token.type !== "link_close");
}

// 链接收尾：http(s) 补 target/rel；file:// 改写成文件徽章（文件名已隐含就不重复显示标签）。
// validateLink 已挡下其余协议，这里能见到的 link_open 只有这两类。
function rewriteLinks(state) {
  for (const block of state.tokens) {
    if (block.type !== "inline" || !Array.isArray(block.children)) continue;
    const source = block.children;
    if (!source.some((token) => token.type === "link_open")) continue;
    const out = [];
    let i = 0;
    while (i < source.length) {
      const token = source[i];
      if (token.type !== "link_open") {
        out.push(token);
        i += 1;
        continue;
      }
      const inner = [];
      let depth = 1;
      let j = i + 1;
      for (; j < source.length; j += 1) {
        const child = source[j];
        if (child.type === "link_open") depth += 1;
        else if (child.type === "link_close") {
          depth -= 1;
          if (depth === 0) break;
        }
        inner.push(child);
      }
      const close = j < source.length && source[j].type === "link_close" ? source[j] : null;
      i = j + 1;
      const href = attrValue(token, "href");
      const cleaned = stripNestedLinks(inner);
      if (/^https?:\/\//i.test(href)) {
        token.attrSet("target", "_blank");
        token.attrSet("rel", "noopener noreferrer");
        out.push(token, ...cleaned);
        if (close) out.push(close);
        continue;
      }
      const name = fileBadgeName(href);
      const baseName = fileBadgeName(href.split("#")[0]);
      const label = innerText(cleaned);
      const labelKey = normalizeLabel(label);
      const autoLink = token.markup === "linkify" || token.markup === "autolink";
      const keepLabel =
        !autoLink &&
        Boolean(label) &&
        labelKey !== normalizeLabel(baseName) &&
        labelKey !== normalizeLabel(name) &&
        labelKey !== normalizeLabel(href);
      if (keepLabel) {
        out.push(...cleaned);
        const gap = new state.Token("text", "", 0);
        gap.content = " ";
        out.push(gap);
      }
      out.push(fileRefToken(state, href));
    }
    block.children = out;
  }
}

// GFM 任务列表：列表项开头的 `[ ] ` / `[x] ` 变成不可交互的只读方框，正文保持原样。
function taskListMarks(state) {
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== "list_item_open") continue;
    if (tokens[i + 1]?.type !== "paragraph_open") continue;
    const inline = tokens[i + 2];
    if (inline?.type !== "inline" || !Array.isArray(inline.children)) continue;
    const first = inline.children[0];
    if (first?.type !== "text") continue;
    const match = /^\[([ xX])\]\s+/.exec(first.content);
    if (!match) continue;
    const checked = match[1].toLowerCase() === "x";
    first.content = first.content.slice(match[0].length);
    const mark = new state.Token("chat_task", "", 0);
    mark.meta = { checked };
    inline.children.unshift(mark);
  }
}

function createChatMarkdown() {
  const md = new MarkdownIt({
    html: false,
    breaks: true,
    linkify: true,
    maxNesting: 32,
  });
  // 中文标点紧贴 `**` / `~~` 时也能闭合强调（CommonMark 默认把全角标点当标点，会判成打不开）。
  md.use(markdownItCjkFriendly);
  // markdown-it 默认在嵌套层级达到上限时把剩余行直接丢弃；对对话栏来说那是吞内容。
  // 包一层 tokenize：到上限时把剩余内容按转义文本段落输出，保留全部文字。
  md.block.tokenize = function tokenize(state, startLine, endLine) {
    const rules = this.ruler.getRules("");
    const len = rules.length;
    const maxNesting = state.md.options.maxNesting;
    let line = startLine;
    let hasEmptyLines = false;
    while (line < endLine) {
      state.line = line = state.skipEmptyLines(line);
      if (line >= endLine) break;
      if (state.sCount[line] < state.blkIndent) break;
      if (state.level >= maxNesting) {
        // 仅把这层容器里、仍未退出的行降级为转义文本；遇到退回外层（缩进小于 blkIndent 或已离开
        // 引用范围）的行就停下，把剩余内容交还给外层解析，避免列表后的正文与链接一起被吞成纯文本。
        let capEnd = line;
        let lastContent = line;
        while (capEnd < endLine && (state.isEmpty(capEnd) || state.sCount[capEnd] >= state.blkIndent)) {
          if (!state.isEmpty(capEnd)) lastContent = capEnd;
          capEnd += 1;
        }
        const text = state
          .getLines(line, lastContent + 1, state.blkIndent, false)
          .replace(/^[ \t]+/gm, "")
          .replace(/\n+$/, "");
        if (text.trim()) {
          const open = state.push("paragraph_open", "p", 1);
          open.block = true;
          const literal = state.push("chat_block_literal", "", 0);
          literal.block = false;
          literal.content = text;
          const close = state.push("paragraph_close", "p", -1);
          close.block = true;
        }
        state.line = lastContent + 1;
        break;
      }
      const prevLine = state.line;
      let ok = false;
      for (let i = 0; i < len; i += 1) {
        ok = rules[i](state, line, endLine, false);
        if (ok) {
          if (prevLine >= state.line) throw new Error("block rule didn't increment state.line");
          break;
        }
      }
      if (!ok) throw new Error("none of the block rules matched");
      state.tight = !hasEmptyLines;
      if (state.isEmpty(state.line - 1)) hasEmptyLines = true;
      line = state.line;
      if (line < endLine && state.isEmpty(line)) {
        hasEmptyLines = true;
        line += 1;
        state.line = line;
      }
    }
  };
  md.validateLink = (url) => {
    const value = String(url || "");
    return value.length <= MAX_DESTINATION_LENGTH && ALLOWED_DESTINATION.test(value);
  };
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
  md.inline.ruler.at("image", keepImageLiteral);
  md.core.ruler.after("linkify", "chat_links_and_files", rewriteLinks);
  md.core.ruler.after("chat_links_and_files", "chat_task_list", taskListMarks);
  md.renderer.rules.chat_image_literal = (tokens, idx) => escapeHtml(tokens[idx].content);
  md.renderer.rules.chat_block_literal = (tokens, idx) => escapeHtml(tokens[idx].content).replace(/\n/g, "<br>\n");
  md.renderer.rules.chat_task = (tokens, idx) => {
    const checked = Boolean(tokens[idx].meta?.checked);
    return (
      '<span class="chat-task' +
      (checked ? " is-done" : "") +
      '" role="img" aria-label="' +
      (checked ? "Done" : "Not done") +
      '"></span>'
    );
  };
  md.renderer.rules.s_open = () => "<del>";
  md.renderer.rules.s_close = () => "</del>";

  md.renderer.rules.code_inline = (tokens, idx) =>
    "<code>" + escapeHtml(tokens[idx].content).replace(/\/(?=.)/g, "/<wbr>") + "</code>";

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const info = String(token.info || "").trim();
    const lang = info.split(/\s+/)[0];
    return (
      '<div class="chat-code"><div class="chat-code-head">' +
      (lang ? '<span class="chat-code-lang">' + escapeHtml(lang) + "</span>" : "<span></span>") +
      '<button type="button" class="chat-code-copy" data-copy-label="Copy" aria-label="Copy code">Copy</button></div><pre><code' +
      (lang ? ' class="language-' + escapeAttr(lang) + '"' : "") +
      ">" +
      escapeHtml(token.content.replace(/\n$/, "")) +
      "</code></pre></div>\n"
    );
  };
  md.renderer.rules.code_block = (tokens, idx) =>
    '<div class="chat-code"><div class="chat-code-head"><span></span><button type="button" class="chat-code-copy" data-copy-label="Copy" aria-label="Copy code">Copy</button></div><pre><code>' +
    escapeHtml(tokens[idx].content.replace(/\n$/, "")) +
    "</code></pre></div>\n";

  md.renderer.rules.chat_file_ref = (tokens, idx) => {
    const token = tokens[idx];
    const href = attrValue(token, "title");
    const name = attrValue(token, "data-name");
    return (
      '<button type="button" class="chat-file-ref" title="' +
      escapeAttr(href) +
      '" data-copy="' +
      escapeAttr(attrValue(token, "data-copy")) +
      '" data-copy-label="' +
      escapeAttr(name) +
      '" aria-label="Copy path ' +
      escapeAttr(href) +
      '"><span class="chat-file-ref-name">' +
      escapeHtml(name) +
      "</span></button>"
    );
  };

  md.renderer.rules.table_open = () => '<div class="chat-table"><table>\n';
  md.renderer.rules.table_close = () => "</table></div>\n";
  return md;
}

const chatMarkdown = createChatMarkdown();

function renderChatMarkdown(text) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!source.trim()) return "";
  return chatMarkdown.render(source).trim();
}

export { renderChatMarkdown, fileBadgeName };
