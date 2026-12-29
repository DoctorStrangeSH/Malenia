import {
  createElement, ArrowUp, ArrowUpRight, PanelLeft, Plus, Search, BookOpen, Settings2, Settings,
  Paperclip, Copy, Check, ChevronDown, ChevronLeft, ChevronRight, Moon, Sun, Pin, PinOff,
  Trash2, Pencil, MessageSquare, Ellipsis, Plug, Square, X, RotateCcw, FileText, Wallet,
  Zap, Sparkles, Lightbulb, ChartColumn, ListChecks, Feather, Eye, EyeOff, KeyRound, Calculator,
  ShieldCheck, BookmarkPlus, CircleDashed, CircleAlert, LoaderCircle, FilePlus2, RefreshCw
} from "lucide";

const shapes = {ArrowUp, ArrowUpRight, PanelLeft, Plus, Search, BookOpen, Settings2, Settings,
  Paperclip, Copy, Check, ChevronDown, ChevronLeft, ChevronRight, Moon, Sun, Pin, PinOff,
  Trash2, Pencil, MessageSquare, Ellipsis, Plug, Square, X, RotateCcw, FileText, Wallet,
  Zap, Sparkles, Lightbulb, ChartColumn, ListChecks, Feather, Eye, EyeOff, KeyRound, Calculator,
  ShieldCheck, BookmarkPlus, CircleDashed, CircleAlert, LoaderCircle, FilePlus2, RefreshCw};

export const icon = (id, size = 18) => createElement(shapes[id], {
  width: size, height: size, "stroke-width": 1.8, "aria-hidden": "true"
});

export function h(tag, css = "", ...parts) {
  const item = document.createElement(tag);
  item.className = css;
  item.append(...parts.filter(x => x != null && x !== false));
  return item;
}

export const div = (css, ...parts) => h("div", css, ...parts);
export function mark() {
  const img = h("img", "mark");
  img.alt = "";
  img.src = new URL("./mark.svg", import.meta.url).href;
  return img;
}
export function btn(label, glyph, click, css = "btn") {
  const b = h("button", css, glyph && icon(glyph), label);
  b.type = "button";
  b.onclick = click;
  return b;
}
export function tool(label, glyph, click, css = "") {
  const b = btn("", glyph, click, "tool " + css);
  b.title = label;
  b.setAttribute("aria-label", label);
  return b;
}
export function input(label, type = "text", value = "") {
  const item = h("input", "input");
  Object.assign(item, {type, value, placeholder: label, autocomplete: "off", spellcheck: false});
  item.setAttribute("aria-label", label);
  return item;
}

let timer, previousToast;
export function toast(text) {
  // Body siblings are inert and behind the backdrop while a dialog is open.
  const status = modal.open ? modal.querySelector(".dialog-notice") : document.getElementById("toast");
  if (previousToast) previousToast.hidden = true;
  previousToast = status;
  status.textContent = text;
  status.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => status.hidden = true, 3600);
}

const modal = h("dialog", "dialog");
modal.setAttribute("aria-labelledby", "dialog-title");
modal.addEventListener("click", e => {
  if (e.target === modal) closeDialog();
});
modal.addEventListener("close", () => { if (!modal.open) modal.replaceChildren(); });
document.body.append(modal, Object.assign(div("toast"), { id:"toast", hidden:true, role:"status" }));
export function closeDialog() { modal.close(); }
export function dialog(title, ...parts) {
  const head = h("h2", "", title);
  head.id = "dialog-title";
  modal.replaceChildren(div("dialog-frame", div("dialog-head", head, tool("Закрыть", "X", closeDialog)),
    Object.assign(div("dialog-notice"), {hidden:true, role:"status"}), div("dialog-body", ...parts)));
  if (!modal.open) modal.showModal();
  modal.querySelector(".dialog-body").scrollTop = 0;
  modal.querySelector("[autofocus]")?.focus();
}
export function confirmDialog(title, message, action, callback) {
  const submit = btn(action, null, async () => {
    submit.disabled = true;
    try { await callback(); if (submit.isConnected) closeDialog(); }
    catch (e) { error.textContent = String(e); submit.disabled = false; }
  }, "btn danger");
  const error = div("error");
  dialog(title, h("p", "muted", message), error,
    div("actions", btn("Отмена", null, closeDialog), submit));
}

export function popup(target, ...items) {
  const menu = div("popup", ...items);
  menu.setAttribute("popover", "auto");
  (target.closest("dialog") || document.body).append(menu);
  menu.addEventListener("toggle", () => {
    if (!menu.matches(":popover-open")) menu.remove();
  });
  menu.addEventListener("click", e => {
    if (e.target.closest("button:enabled")) menu.hidePopover();
  }, {capture:true});
  menu.showPopover();
  const r = target.getBoundingClientRect();
  const left = Math.max(10, Math.min(innerWidth - menu.offsetWidth - 10, r.left));
  const top = r.bottom + menu.offsetHeight + 10 < innerHeight ? r.bottom + 5 : r.top - menu.offsetHeight - 5;
  Object.assign(menu.style, {left:left+"px", top:Math.max(8, top)+"px"});
  const current = menu.querySelector("button[aria-pressed=true]:enabled") || menu.querySelector("button:enabled");
  current?.focus({preventScroll:true});
  menu.onkeydown = e => {
    if (!["ArrowDown","ArrowUp"].includes(e.key)) return;
    const list = [...menu.querySelectorAll("button:enabled")];
    e.preventDefault();
    list[(list.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
  };
}

// Fixed Bézier curves. Path data is independent of chat and model output.
export function silk() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 1200 480");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("silk");
  const lines = Array.from({length: 66}, (_, i) => {
    const t = i / 65;
    const d = `M -5 ${112+156*t} C 170 ${98+286*t}, 225 ${465-175*t}, 467 ${340-90*t}
      S 785 ${90+355*t}, 1000 ${177+62*t} S 1150 ${48+126*t}, 1210 ${77+135*t}`;
    return `<path d="${d}" stroke="url(#veil)" stroke-width=".75"/>`;
  }).join("");
  svg.innerHTML = `<defs><linearGradient id="veil">
    <stop stop-color="#8982fa" stop-opacity=".45"/><stop offset=".18" stop-color="#c1a8ff" stop-opacity=".3"/>
    <stop offset=".4" stop-color="#c5a6fa" stop-opacity="0"/><stop offset=".58" stop-color="#d697f0" stop-opacity="0"/>
    <stop offset=".8" stop-color="#cba0f4" stop-opacity=".28"/><stop offset="1" stop-color="#a193fc" stop-opacity=".52"/>
    </linearGradient></defs><g fill="none">${lines}</g>`;
  return svg;
}
