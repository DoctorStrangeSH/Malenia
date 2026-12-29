// Render a small, deliberately passive Markdown subset. Model output may be
// hostile. Only fixed elements are created and all user content is text.
function node(tag, className = "", text = "") {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function copyButton(label, value, isLink = false) {
  const button = node("button", isLink ? "md-link" : "md-copy", label);
  button.type = "button";
  button.title = isLink ? "Скопировать адрес " + value : "Скопировать код";
  let reset;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = "Скопировано";
    } catch {
      button.textContent = "Нет доступа к буферу";
    }
    clearTimeout(reset);
    reset = setTimeout(() => { button.textContent = label; }, 1800);
  });
  return button;
}

const tags = { "**": "strong", "__": "strong", "*": "em", "_": "em", "~~": "s" };
function inline(target, text) {
  // Delimiters get their own fragment until closed. Unmatched ones stay
  // literal. Bound nesting even for deliberately malformed replies.
  const stack = [{ body: target }];
  const tokens = /\\([\\`*_~|[\]])|`([^`\n]+)`|!?\[([^\[\]\n]{1,300})\]\((https?:\/\/[^\s()]{1,2048})\)|\*\*|__|~~|\*|_/gi;
  let offset = 0;
  for (const match of text.matchAll(tokens)) {
    const [token, escaped, code, label, url] = match;
    const { body, mark } = stack.at(-1);
    if (match.index > offset) body.append(text.slice(offset, match.index));
    offset = match.index + token.length;
    const prev = text[match.index - 1] || "";
    const next = text[offset] || "";
    if (escaped) body.append(escaped);
    else if (code) body.append(node("code", "", code));
    else if (url) body.append(copyButton(label, url, true));
    else if (token.startsWith("_") && /[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next)) {
      body.append(token); // Keep snake_case_identifiers intact.
    } else if (token === mark && /\S/.test(prev)) {
      const el = node(tags[mark]);
      el.append(body);
      stack.pop();
      stack.at(-1).body.append(el);
    } else if (/\S/.test(next) && stack.length < 10) {
      stack.push({ mark: token, body: document.createDocumentFragment() });
    } else body.append(token);
  }
  if (offset < text.length) stack.at(-1).body.append(text.slice(offset));
  while (stack.length > 1) {
    const { mark, body } = stack.pop();
    stack.at(-1).body.append(mark, body);
  }
  return target;
}

function codeBlock(language, text) {
  const frame = node("div", "md-code");
  const bar = node("div", "md-toolbar");
  bar.append(node("span", "", language || "Код"), copyButton("Копировать", text));
  const pre = node("pre");
  pre.append(node("code", "", text));
  frame.append(bar, pre);
  return frame;
}

function cells(line) {
  const parts = [];
  let value = "", inCode = false;
  for (const char of line.trim()) {
    if (char === "`") inCode = !inCode;
    if (char === "|" && !inCode && !value.endsWith("\\")) {
      parts.push(value.trim());
      value = "";
    } else value += char;
  }
  parts.push(value.trim());
  if (!parts[0]) parts.shift();
  if (!parts.at(-1)) parts.pop();
  return parts;
}

function tableHeader(lines, i) {
  if (!lines[i].includes("|") || !lines[i + 1]?.includes("|")) return false;
  const rule = cells(lines[i + 1]);
  return rule.length > 0 && rule.every(c => /^:?-{2,}:?$/.test(c)) && cells(lines[i]).length === rule.length;
}

function tableRow(line, tag) {
  const tr = node("tr");
  for (const cell of cells(line)) tr.append(inline(node(tag), cell));
  return tr;
}

const header = /^ {0,3}(#{1,6})\s+(.+)/;
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const quote = /^ {0,3}> ?/;
const item = /^( *)([-*+]|\d{1,9}[.)])\s+(.+)/;
const isOrdered = marker => marker.length > 1;

function blocks(parent, lines, depth = 0) {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const start = line.match(fence);
    const heading = line.match(header);
    const first = line.match(item);
    if (start) {
      const begin = ++i;
      while (i < lines.length && !lines[i].trim().startsWith(start[1])) i++;
      parent.append(codeBlock(start[2].trim().slice(0, 60), lines.slice(begin, i).join("\n")));
      i++;
    } else if (heading) {
      parent.append(inline(node("h" + heading[1].length), heading[2]));
      i++;
    } else if (rule.test(line)) {
      parent.append(node("hr"));
      i++;
    } else if (tableHeader(lines, i)) {
      const frame = node("div", "table-wrap");
      const table = node("table");
      const head = node("thead");
      const body = node("tbody");
      head.append(tableRow(line, "th"));
      i += 2;
      while (i < lines.length && lines[i].includes("|") && !fence.test(lines[i])) {
        body.append(tableRow(lines[i++], "td"));
      }
      table.append(head, body);
      frame.append(table);
      parent.append(frame);
    } else if (quote.test(line) && depth < 8) {
      const inner = [];
      while (i < lines.length && quote.test(lines[i])) inner.push(lines[i++].replace(quote, ""));
      const block = node("blockquote");
      blocks(block, inner, depth + 1);
      parent.append(block);
    } else if (first && depth < 8) {
      const ordered = isOrdered(first[2]);
      const list = node(ordered ? "ol" : "ul");
      if (ordered) list.start = parseInt(first[2], 10);
      const indent = first[1].length;
      while (i < lines.length) {
        const row = lines[i].match(item);
        if (!row || row[1].length !== indent || isOrdered(row[2]) !== ordered) break;
        const li = node("li");
        const inner = [row[3]];
        i++;
        while (i < lines.length && lines[i].startsWith(" ".repeat(indent + 1))) {
          inner.push(lines[i++].slice(indent + 1).replace(/^ /, ""));
        }
        blocks(li, inner, depth + 1);
        list.append(li);
      }
      parent.append(list);
    } else {
      const begin = i++;
      while (i < lines.length && lines[i].trim() && !header.test(lines[i]) &&
        !rule.test(lines[i]) && !quote.test(lines[i]) && !item.test(lines[i]) &&
        !fence.test(lines[i]) && !tableHeader(lines, i)) i++;
      parent.append(inline(node("p"), lines.slice(begin, i).join("\n")));
    }
  }
}

export function markdown(text) {
  const result = node("div", "markdown");
  blocks(result, text.replace(/\r\n?/g, "\n").split("\n"));
  return result;
}
