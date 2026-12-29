import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { parseFragment } from "parse5";

import { fileBadgeName, renderChatMarkdown } from "../src/chat-markdown.js";

// 对话栏 Agent 回复的渲染器（GFM，源在 src/chat-markdown.js）：
// 标准语法要进正确的标签；所有文本都先转义；只有 http(s) 生成可点击链接；
// file:// 渲染成可复制路径的文件徽章，其余协议保留原文。

test("paragraphs split on blank lines with GFM line breaks", () => {
  assert.equal(
    renderChatMarkdown("first line\nsecond line\n\nnext paragraph"),
    "<p>first line<br>\nsecond line</p>\n<p>next paragraph</p>",
  );
  assert.equal(renderChatMarkdown("hard  \nbreak"), "<p>hard<br>\nbreak</p>");
});

test("bare br tags use Markdown hard breaks in prose, emphasis, links, and quotes", () => {
  assert.equal(
    renderChatMarkdown("第一行<br>**第二行<br/>第三行**<br />[文档<br>详情](https://example.org)\n\n> A<BR>B"),
    '<p>第一行<br>\n<strong>第二行<br>\n第三行</strong><br>\n<a href="https://example.org" target="_blank" rel="noopener noreferrer">文档<br>\n详情</a></p>\n' +
      "<blockquote>\n<p>A<br>\nB</p>\n</blockquote>",
  );
});

test("escaped text, entities, code and literal images never turn into line breaks", () => {
  assert.equal(
    renderChatMarkdown("\\<br> &lt;br/&gt; `<br>` ![a<br>b](image.png)"),
    "<p>&lt;br&gt; &lt;br/&gt; <code>&lt;br&gt;</code> ![a&lt;br&gt;b](image.png)</p>",
  );
  const html = renderChatMarkdown("1. **检查**\n   - 预览<br>原文\n\n     ```html\n     a<br>b<br/>c<br />d\n     ```");
  assert.match(html, /<ol>\s*<li><strong>检查<\/strong>\s*<ul>\s*<li>\s*<p>预览<br>\s*原文<\/p>/);
  assert.match(html, /<span class="chat-code-lang">html<\/span>.*aria-label="Copy code"/);
  assert.match(html, /<pre><code class="language-html">a&lt;br&gt;b&lt;br\/&gt;c&lt;br \/&gt;d<\/code><\/pre>/);
});

test("KaTeX renders inline math next to Chinese text, inside bold and in table cells", () => {
  const html = renderChatMarkdown(String.raw`训练块长 $K_{\text{train}}$ 与推理步长 $K_{\text{sample}}$
证出$[4,12]$宽平稳高原。用细块 $K_{\text{sample}}=2$、MCTS 用粗块 $8$。
**加粗里含 $K_{\text{train}}$**

| 步长 | 长度 |
| --- | --- |
| $8$ | \(K_{\text{train}}\) |`);
  assert.equal(html.match(/class="katex"/g)?.length, 8);
  assert.match(html, /<strong>加粗里含 <span class="katex">/);
  assert.equal(html.match(/<td><span class="katex">/g)?.length, 2);
  assert.doesNotMatch(html, /\$|katex-error/);
});

test("both LaTeX display delimiters render single and multiline equations", () => {
  const html = renderChatMarkdown(String.raw`$$
\sum_{i=1}^n \frac{1}{i}
$$

\[E=mc^2\]`);
  assert.equal(html.match(/class="katex-display"/g)?.length, 2);
  assert.doesNotMatch(html, /katex-error/);
});

test("currency, escaped dollars and code stay literal", () => {
  for (const text of ["$100", "50$", "Pay $100 or $50", String.raw`\$8\$`]) {
    assert.equal(renderChatMarkdown(text), `<p>${text.replaceAll("\\", "")}</p>`);
  }
  const html = renderChatMarkdown("`$x$`\n\n```math\n$$x$$\n```");
  assert.match(html, /<code>\$x\$<\/code>/);
  assert.match(html, /<code class="language-math">\$\$x\$\$<\/code>/);
});

test("inline math cannot consume the start of a Markdown code span", () => {
  assert.equal(renderChatMarkdown("预算 $100，模板 `${amount}`。"), "<p>预算 $100，模板 <code>${amount}</code>。</p>");
  const mixed = renderChatMarkdown("**预算 $100，模板 ```${amount}```**，步长 $8$。");
  assert.match(mixed, /<strong>预算 \$100，模板 <code>\$\{amount\}<\/code><\/strong>，步长 <span class="katex">/);
  assert.equal(renderChatMarkdown("预算 $100，代码 `x`，余额 50$"), "<p>预算 $100，代码 <code>x</code>，余额 50$</p>");
  assert.equal(renderChatMarkdown("示例 \\(文字 `\\)`"), "<p>示例 (文字 <code>\\)</code></p>");
  assert.match(
    renderChatMarkdown("$x$，\\` 预算 $100，模板 `${amount}`。"),
    /` 预算 \$100，模板 <code>\$\{amount\}<\/code>/,
  );
});

test("file badges keep formula labels even when the plain text repeats the filename", () => {
  for (const label of [String.raw`$K_{\text{train}}$`, "train.py $x$"]) {
    const html = renderChatMarkdown(`[${label}](file:///src/train.py#L42)`);
    assert.match(html, /class="katex".*<button type="button" class="chat-file-ref".*>train\.py:L42<\/span>/);
    assert.match(html, /data-copy="file:\/\/\/src\/train\.py#L42"/);
  }
});

test("invalid math falls back locally and untrusted TeX cannot create HTML, links or images", () => {
  const html = renderChatMarkdown(String.raw`$\frac{<img src=x>}{$
$\htmlClass{injected}{x}$ $\href{javascript:alert(1)}{x}$ $\includegraphics{https://example.org/a.png}$
**after** $x$`);
  assert.match(html, /class="katex-error"/);
  assert.match(html, /&lt;img src=x&gt;/);
  assert.doesNotMatch(html, /<(?:a|img|script)\b|class="injected"|href=/i);
  assert.match(html, /<strong>after<\/strong> <span class="katex">/);

  const deep = renderChatMarkdown("$" + "{".repeat(5000) + "<img>$ **still here**");
  assert.match(deep, /&lt;img&gt;/);
  assert.match(deep, /<strong>still here<\/strong>/);
});

test("headings render as real heading levels", () => {
  assert.equal(
    renderChatMarkdown("# Title\n### Sub ##\n## C#\ntext"),
    "<h1>Title</h1>\n<h3>Sub</h3>\n<h2>C#</h2>\n<p>text</p>",
  );
});

test("nested ordered and unordered lists keep their structure and start numbers", () => {
  assert.equal(
    renderChatMarkdown("1. one\n   1. sub\n   2. sub2\n2. two"),
    "<ol>\n<li>one\n<ol>\n<li>sub</li>\n<li>sub2</li>\n</ol>\n</li>\n<li>two</li>\n</ol>",
  );
  assert.equal(
    renderChatMarkdown("- a\n  - b\n    - c\n- d"),
    "<ul>\n<li>a\n<ul>\n<li>b\n<ul>\n<li>c</li>\n</ul>\n</li>\n</ul>\n</li>\n<li>d</li>\n</ul>",
  );
  assert.match(renderChatMarkdown("3. third"), /^<ol start="3">\n<li>third<\/li>\n<\/ol>$/);
});

test("task list markers render as read-only checkboxes", () => {
  assert.equal(
    renderChatMarkdown("- [x] done\n- [ ] todo"),
    "<ul>\n" +
      '<li><span class="chat-task is-done" role="img" aria-label="Done"></span>done</li>\n' +
      '<li><span class="chat-task" role="img" aria-label="Not done"></span>todo</li>\n' +
      "</ul>",
  );
});

test("fenced code blocks carry a language label, copy control, and escaped literal content", () => {
  assert.equal(
    renderChatMarkdown('```js\nconst a = 1 < 2 && "q";\n**not bold**\n```'),
    '<div class="chat-code"><div class="chat-code-head"><span class="chat-code-lang">js</span>' +
      '<button type="button" class="chat-code-copy" data-copy-label="Copy" aria-label="Copy code">Copy</button>' +
      '</div><pre><code class="language-js">const a = 1 &lt; 2 &amp;&amp; &quot;q&quot;;\n**not bold**</code></pre></div>',
  );
  assert.equal(
    renderChatMarkdown("```\nopen"),
    '<div class="chat-code"><div class="chat-code-head"><span></span>' +
      '<button type="button" class="chat-code-copy" data-copy-label="Copy" aria-label="Copy code">Copy</button>' +
      "</div><pre><code>open</code></pre></div>",
  );
});

test("inline code is protected and offers slash wrap points", () => {
  assert.equal(
    renderChatMarkdown("use `**literal**` and **bold** and *it* and _it2_ and snake_case_name"),
    "<p>use <code>**literal**</code> and <strong>bold</strong> and <em>it</em> and <em>it2</em> and snake_case_name</p>",
  );
  assert.equal(
    renderChatMarkdown("open `/root/.agents/skills/qw-design/` now"),
    "<p>open <code>/<wbr>root/<wbr>.agents/<wbr>skills/<wbr>qw-design/</code> now</p>",
  );
});

test("emphasis spans inline code and closes against CJK punctuation", () => {
  assert.equal(
    renderChatMarkdown("**直接通过内网 HTTP（支持北极星寻址）**调用，不经过"),
    "<p><strong>直接通过内网 HTTP（支持北极星寻址）</strong>调用，不经过</p>",
  );
  assert.equal(
    renderChatMarkdown("1. **确认 `designspace-skills` 已改名**：实地核对，已更名为 **`qw-design`**（见上）"),
    "<ol>\n<li><strong>确认 <code>designspace-skills</code> 已改名</strong>：实地核对，已更名为 <strong><code>qw-design</code></strong>（见上）</li>\n</ol>",
  );
});

test("strikethrough renders as del and stays literal inside code", () => {
  assert.equal(
    renderChatMarkdown("~~gone~~ and ~single~ and `~~code~~`"),
    "<p><del>gone</del> and ~single~ and <code>~~code~~</code></p>",
  );
});

test("http(s) links open in a new tab and bare URLs linkify only when allowed", () => {
  assert.equal(
    renderChatMarkdown("see [docs](https://example.com/a?b=1&c=2) and https://x.y/z"),
    '<p>see <a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">docs</a> and ' +
      '<a href="https://x.y/z" target="_blank" rel="noopener noreferrer">https://x.y/z</a></p>',
  );
  assert.equal(
    renderChatMarkdown("[docs](https://example.test/Foo_(bar)) and (https://example.test/Foo_(bar))."),
    '<p><a href="https://example.test/Foo_(bar)" target="_blank" rel="noopener noreferrer">docs</a> and ' +
      '(<a href="https://example.test/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://example.test/Foo_(bar)</a>).</p>',
  );
  assert.equal(
    renderChatMarkdown("[x][ref]\n\n[ref]: https://example.test/r"),
    '<p><a href="https://example.test/r" target="_blank" rel="noopener noreferrer">x</a></p>',
  );
  // 不做模糊 linkify：www.example.com、裸域名和邮箱都不自动变链接。
  assert.equal(renderChatMarkdown("www.example.com a@b.com ftp://x.y"), "<p>www.example.com a@b.com ftp://x.y</p>");
});

test("file:// links become copyable file badges instead of raw markdown", () => {
  const html = renderChatMarkdown(
    "[lure_asset_api.go](file:///root/treehouse/cloud_firewall_backend/src/cfw-honeypot/pothandle/lure_asset_api.go#L658)",
  );
  assert.equal(
    html,
    '<p><button type="button" class="chat-file-ref" title="file:///root/treehouse/cloud_firewall_backend/src/cfw-honeypot/pothandle/lure_asset_api.go#L658" ' +
      'data-copy="file:///root/treehouse/cloud_firewall_backend/src/cfw-honeypot/pothandle/lure_asset_api.go#L658" ' +
      'data-copy-label="lure_asset_api.go:L658" aria-label="Copy path file:///root/treehouse/cloud_firewall_backend/src/cfw-honeypot/pothandle/lure_asset_api.go#L658">' +
      '<span class="chat-file-ref-name">lure_asset_api.go:L658</span></button></p>',
  );
  // 自定义标签不是文件名本身时，保留标签文字再跟徽章。
  assert.match(
    renderChatMarkdown("[站点测绘入口](file:///x/a/clb_lure_site_recon.go#L374-L553)"),
    /^<p>站点测绘入口 <button type="button" class="chat-file-ref"[^>]*data-copy-label="clb_lure_site_recon\.go:L374-L553"[^>]*><span class="chat-file-ref-name">clb_lure_site_recon\.go:L374-L553<\/span><\/button><\/p>$/,
  );
  // 未编码的空格也能读成短名。
  assert.equal(fileBadgeName("file:///root/a%20b/c.go#L12"), "c.go:L12");
  assert.equal(fileBadgeName("file:///root/a/b.go"), "b.go");
  assert.equal(renderChatMarkdown("[x](file:///root/b.go)"), renderChatMarkdown("[x](file:///root/b.go)"));
  assert.doesNotMatch(renderChatMarkdown("[x](file:///root/b.go)"), /<a /);
});

test("unsafe and unknown protocols never become clickable links", () => {
  assert.equal(renderChatMarkdown("[bad](javascript:alert(1))"), "<p>[bad](javascript:alert(1))</p>");
  assert.equal(
    renderChatMarkdown("[d](data:text/html,<script>alert(1)</script>)"),
    "<p>[d](data:text/html,&lt;script&gt;alert(1)&lt;/script&gt;)</p>",
  );
  assert.equal(
    renderChatMarkdown("[j](JaVaScRiPt:alert(1)) [v](vbscript:msgbox(1)) [r](foo/bar) [m](mailto:a@b.c)"),
    "<p>[j](JaVaScRiPt:alert(1)) [v](vbscript:msgbox(1)) [r](foo/bar) [m](mailto:a@b.c)</p>",
  );
  assert.equal(
    renderChatMarkdown("<javascript:alert(1)> <data:text/html,x>"),
    "<p>&lt;javascript:alert(1)&gt; &lt;data:text/html,x&gt;</p>",
  );
  assert.equal(
    renderChatMarkdown("[x](https://example.test/" + "a".repeat(2_049) + ")"),
    "<p>[x](https://example.test/" + "a".repeat(2_049) + ")</p>",
  );
});

test("raw html is escaped, never interpreted", () => {
  assert.equal(
    renderChatMarkdown('<img src=x onerror=alert(1)> <script>alert(2)</script> and & and "q"\n\n<div>block</div>'),
    "<p>&lt;img src=x onerror=alert(1)&gt; &lt;script&gt;alert(2)&lt;/script&gt; and &amp; and &quot;q&quot;</p>\n" +
      "<p>&lt;div&gt;block&lt;/div&gt;</p>",
  );
});

test("markdown images stay literal text and never load external resources", () => {
  assert.equal(
    renderChatMarkdown(
      'before ![*alt*](https://example.com/image_(1).png "*caption*") and ![_alt_](image.png) and ![shortcut] after',
    ),
    "<p>before ![*alt*](https://example.com/image_(1).png &quot;*caption*&quot;) and ![_alt_](image.png) and ![shortcut] after</p>",
  );
  assert.doesNotMatch(renderChatMarkdown("![x](https://example.com/a.png)"), /<img/);
  assert.equal(renderChatMarkdown("![x](javascript:alert(1))"), "<p>![x](javascript:alert(1))</p>");
});

const TABLE_OPEN = '<div class="chat-table"><table>';

test("a wide GFM table keeps one scroll wrapper and all three forms of br in cells", () => {
  const path = "packages/web/src/components/conversation/markdown/blocks/CodeBlockRenderer.tsx";
  const html = renderChatMarkdown(
    "| 模块 | 文件 | 说明<br>状态 |\n| --- | --- | --- |\n| 代码 | `" + path + "` | 一<br>二<br/>三<br />四 |",
  );
  assert.ok(html.startsWith(TABLE_OPEN));
  assert.ok(html.endsWith("</table></div>"));
  assert.match(html, /<th>说明<br>\s*状态<\/th>/);
  assert.match(html, /<td>一<br>\s*二<br>\s*三<br>\s*四<\/td>/);
  assert.ok(html.replaceAll("<wbr>", "").includes("<td><code>" + path + "</code></td>"));
  assert.doesNotMatch(html, /&lt;br/i);
});

test("br accepts no attributes and does not enable any other raw HTML or unsafe links", () => {
  const html = renderChatMarkdown(
    [
      '<br onerror="alert(1)"><br/><br style="color:red"><br/onclick=x><bravo>',
      "<script>alert(1)</script><style>body{display:none}</style><iframe src=x></iframe>",
      "| 安全 | 内容 |\n|---|---|\n| <img src=x onerror=alert(1)> | <br onmouseover=x> |",
      "[x](javascript:alert(1)) [y](data:text/html,hi) [z](java&#x73;cript:alert(1))",
      '[ok](https://example.org "a<br>b")',
    ].join("\n\n"),
  );
  const tags = [];
  function inspect(node) {
    if (node.tagName) {
      tags.push(node.tagName);
      assert.ok(node.attrs.every(({ name }) => !name.startsWith("on")));
      if (node.tagName === "br") assert.deepEqual(node.attrs, []);
      if (node.tagName === "a") {
        const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
        assert.deepEqual(attrs, {
          href: "https://example.org",
          title: "a<br>b",
          target: "_blank",
          rel: "noopener noreferrer",
        });
      }
    }
    node.childNodes?.forEach(inspect);
  }
  inspect(parseFragment(html));
  assert.deepEqual(
    tags.filter((name) => ["br", "a", "script", "style", "iframe", "img"].includes(name)),
    ["br", "a"],
  );
  assert.match(html, /&lt;br onerror=/);
  assert.match(html, /&lt;bravo&gt;/);
});

test("GFM tables render with alignment, inline markup, and inline HTML escaped", () => {
  assert.equal(
    renderChatMarkdown("| # | 名称 | 数量 |\n|:--|:-:|--:|\n| 1 | **a** | `x` |\n| 2 |\n| 3 | c | d | extra |"),
    TABLE_OPEN +
      '\n<thead>\n<tr>\n<th style="text-align:left">#</th>\n<th style="text-align:center">名称</th>\n<th style="text-align:right">数量</th>\n</tr>\n</thead>\n' +
      '<tbody>\n<tr>\n<td style="text-align:left">1</td>\n<td style="text-align:center"><strong>a</strong></td>\n<td style="text-align:right"><code>x</code></td>\n</tr>\n' +
      '<tr>\n<td style="text-align:left">2</td>\n<td style="text-align:center"></td>\n<td style="text-align:right"></td>\n</tr>\n' +
      '<tr>\n<td style="text-align:left">3</td>\n<td style="text-align:center">c</td>\n<td style="text-align:right">d</td>\n</tr>\n</tbody>\n</table></div>',
  );
});

test("table cells escape raw html and keep non-http links literal", () => {
  const html = renderChatMarkdown(
    '| <script>alert(1)</script> | x |\n|---|---|\n| [a](javascript:alert(1)) | <img src=x onerror=alert(1)> |\n| " onmouseover="alert(1) | [ok](https://e.test/"x) |',
  );
  assert.match(html, /<th>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/th>/);
  assert.match(html, /<td>\[a\]\(javascript:alert\(1\)\)<\/td>/);
  assert.match(html, /<td>&lt;img src=x onerror=alert\(1\)&gt;<\/td>/);
  assert.match(html, /<td>&quot; onmouseover=&quot;alert\(1\)<\/td>/);
  assert.match(html, /<a href="https:\/\/e\.test\/%22x" target="_blank" rel="noopener noreferrer">ok<\/a>/);
});

test("block quotes nest and escape their contents", () => {
  assert.match(
    renderChatMarkdown("> quoted **bold**\n> second\n>\n> > inner\n\nend"),
    /^<blockquote>\n<p>quoted <strong>bold<\/strong><br>\nsecond<\/p>\n<blockquote>\n<p>inner<\/p>\n<\/blockquote>\n<\/blockquote>\n<p>end<\/p>$/,
  );
  assert.equal(
    renderChatMarkdown("> <script>alert(1)</script> [x](javascript:alert(1))"),
    "<blockquote>\n<p>&lt;script&gt;alert(1)&lt;/script&gt; [x](javascript:alert(1))</p>\n</blockquote>",
  );
});

test("thematic breaks split paragraphs and CRLF input is normalized", () => {
  assert.equal(
    renderChatMarkdown("above\r\n\r\n---\r\n\r\n* * *\r\n\r\n___\r\n\r\nbelow"),
    "<p>above</p>\n<hr>\n<hr>\n<hr>\n<p>below</p>",
  );
});

test("leading indentation survives parsing: sibling lists stay siblings and indented code stays code", () => {
  assert.equal(renderChatMarkdown("  - A\n  - B"), "<ul>\n<li>A</li>\n<li>B</li>\n</ul>");
  assert.equal(
    renderChatMarkdown("    code line"),
    '<div class="chat-code"><div class="chat-code-head"><span></span>' +
      '<button type="button" class="chat-code-copy" data-copy-label="Copy" aria-label="Copy code">Copy</button>' +
      "</div><pre><code>code line</code></pre></div>",
  );
  assert.equal(renderChatMarkdown("  - A\n  - B\n"), "<ul>\n<li>A</li>\n<li>B</li>\n</ul>");
});

test("nesting beyond the parser depth cap degrades to escaped text instead of dropping content", () => {
  const deep = Array.from({ length: 40 }, (_, index) => "  ".repeat(index) + "- item " + index).join("\n");
  const withTail = deep + "\n\nAFTER TEXT";
  const html = renderChatMarkdown(withTail);
  assert.match(html, /<ul>/);
  assert.ok(html.includes("item 0"), "first item survives");
  assert.ok(html.includes("item 39"), "last item is not swallowed by the depth cap");
  assert.ok(html.includes("AFTER TEXT"), "text after the deep list survives");
  const deepQuote = ">".repeat(60) + " <script>alert(1)</script> **not bold**\n\nafter";
  const quoteHtml = renderChatMarkdown(deepQuote);
  assert.ok(quoteHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt; **not bold**"));
  assert.ok(!quoteHtml.includes("<script>"));
  assert.ok(quoteHtml.includes("<p>after</p>"));
});

test("only the over-deep range degrades to text; blocks after it still parse normally", () => {
  const deep = Array.from({ length: 40 }, (_, index) => "  ".repeat(index) + "- level " + index).join("\n");
  const html = renderChatMarkdown(
    deep + "\n\nAFTER TEXT\n\n[file](file:///src/a.go) and [link](https://example.com/x)",
  );
  assert.ok(html.includes("level 39"), "the deep list tail survives");
  assert.ok(html.includes("<p>AFTER TEXT</p>"), "a paragraph after the deep list is parsed, not literal text");
  assert.match(
    html,
    /<button type="button" class="chat-file-ref" title="file:\/\/\/src\/a\.go"[^>]*><span class="chat-file-ref-name">a\.go<\/span><\/button>/,
  );
  assert.match(html, /<a href="https:\/\/example\.com\/x" target="_blank" rel="noopener noreferrer">link<\/a>/);
  assert.doesNotMatch(html, /\[file\]\(file:/);
  assert.doesNotMatch(html, /\[link\]\(https:/);
  const quote = ">".repeat(60) + " deep text\n\nafter [ok](https://example.com/y) and [f](file:///src/a.go)";
  const quoteHtml = renderChatMarkdown(quote);
  assert.ok(quoteHtml.includes('<p>after <a href="https://example.com/y"'));
  assert.ok(quoteHtml.includes('class="chat-file-ref"'));
});

test("a custom link label never carries a nested anchor that skips target or rel", () => {
  assert.equal(
    renderChatMarkdown("[参见 <https://example.com>](file:///src/a.go)"),
    "<p>参见 https://example.com " +
      '<button type="button" class="chat-file-ref" title="file:///src/a.go" data-copy="file:///src/a.go" ' +
      'data-copy-label="a.go" aria-label="Copy path file:///src/a.go">' +
      '<span class="chat-file-ref-name">a.go</span></button></p>',
  );
  assert.equal(
    renderChatMarkdown("[**see** <https://a.example/>](https://b.example/)"),
    '<p><a href="https://b.example/" target="_blank" rel="noopener noreferrer"><strong>see</strong> https://a.example/</a></p>',
  );
  assert.equal(
    renderChatMarkdown("[**bold** name](file:///src/a.go)"),
    "<p><strong>bold</strong> name " +
      '<button type="button" class="chat-file-ref" title="file:///src/a.go" data-copy="file:///src/a.go" ' +
      'data-copy-label="a.go" aria-label="Copy path file:///src/a.go">' +
      '<span class="chat-file-ref-name">a.go</span></button></p>',
  );
  // 任何渲染结果里都不应出现嵌套 <a>。
  for (const src of [
    "[参见 <https://example.com>](file:///src/a.go)",
    "[**see** <https://a.example/>](https://b.example/)",
    "plain <https://example.com> and [docs](https://example.com/x)",
  ]) {
    assert.doesNotMatch(renderChatMarkdown(src), /<a [^>]*>[^<]*<a /);
  }
});

test("extreme nested lists and long identifiers render without stalling", () => {
  const deepLists = Array.from({ length: 40 }, (_, index) => "  ".repeat(index) + "- item " + index).join("\n");
  const started = performance.now();
  const deepHtml = renderChatMarkdown(deepLists);
  assert.match(deepHtml, /<ul>/);
  assert.ok(deepHtml.includes("item 39"), "the depth cap must not drop the tail of a deep list");
  const longWord = "`" + "a".repeat(500) + "`";
  assert.match(renderChatMarkdown(longWord), /<code>a{500}<\/code>/);
  const n = 50_000;
  renderChatMarkdown("a | b\n| -" + " ".repeat(n) + "x");
  renderChatMarkdown("- ".repeat(n) + "x");
  renderChatMarkdown(">".repeat(n));
  renderChatMarkdown("x|y\n".repeat(n / 4));
  renderChatMarkdown("[".repeat(15_000) + " " + "![".repeat(15_000));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 10_000, `render took ${Math.round(elapsed)}ms`);
});

test("empty and non-string input render nothing", () => {
  assert.equal(renderChatMarkdown(""), "");
  assert.equal(renderChatMarkdown(undefined), "");
  assert.equal(renderChatMarkdown("\n\n  \n"), "");
});
