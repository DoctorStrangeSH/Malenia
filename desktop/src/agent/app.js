import {invoke} from "@tauri-apps/api/core";
import {icon, h, div, mark, btn, tool, input, dialog, closeDialog, confirmDialog, toast, popup, silk} from "./ui.js";
import {api, prefs, applyPrefs, settings, modelPicker, effortPicker, depth, selectionError,
  modelName, effortName, money, isLocal, contextPicker, localContextSize, reasoningMode} from "./preferences.js";
import {library} from "./instructions.js";
import {markdown} from "./markdown.js";
import * as history from "./history.js";

const state = {
  status:{connected:false, budget:100, spent:0, requests:0, input_tokens:0, output_tokens:0},
  local:{available:false,models:[]}, chat:history.newChat(), skills:[], entries:[], pending:null, starting:true, unavailable:false
};
const drafts = new Map();
const sidebar = h("aside", "side");
const top = h("header","top");
const transcript = div("transcript");
transcript.setAttribute("role","log");
transcript.setAttribute("aria-label","Диалог с Маленией");
const composer = div("composer");
const field = h("textarea","message");
Object.assign(field, {id:"message", placeholder:"Напишите Малении…", rows:1});
field.setAttribute("aria-label","Сообщение");
const selectFile = input("Текстовый файл", "file");
selectFile.hidden = true;
selectFile.accept = ".txt,.md,.csv,.tsv,.json,.log";
let file = null;
const chips = div("chips");
const tools = div("composer-tools");
const problem = div("problem");
const composeZone = div("compose-zone",problem,composer);
composer.append(chips,field,tools,selectFile);

const examples = [
  ["Feather", "Написать текст", "Напиши короткий текст для коллег. Тема — "],
  ["ChartColumn", "Разобрать данные", "Найди в данных закономерности и отклонения, проверь расчёты и кратко объясни выводы.\n\n"],
  ["ListChecks", "Составить план", "Разбей задачу на шаги и укажи, с чего начать. Моя задача — "],
  ["Lightbulb", "Найти идеи", "Предложи пять разных идей и объясни преимущества каждой. Задача — "]
];
const prompts = div("prompts", ...examples.map(([glyph,label,prompt]) => btn(label, glyph, () => {
  field.value += (field.value ? "\n" : "") + prompt;
  resize();
  field.focus();
}, "prompt")));
const welcome = div("welcome",mark(),h("h1","","Чем займёмся?"));
const workspace = h("main","main",silk(),top,div("center",welcome,transcript,composeZone,prompts),
  h("footer","footnote","Маления может ошибаться. Проверяйте важные данные."));
document.getElementById("root").append(sidebar,workspace);
applyPrefs();

const activeSkill = () => state.skills.find(i => i.id === state.chat.skillId && i.status === "approved");
function config(tab) {
  if (state.starting) return toast("Маления запускается…");
  if (state.unavailable) return start(true);
  settings(state,refresh,tab || (isLocal() ? "local" : "key"));
}
function refresh() {
  renderSidebar();
  header();
  controls();
}
function header() {
  top.replaceChildren(modelPicker(state,header),effortPicker(state,header));
  top.classList.toggle("local-active",isLocal());
  if (isLocal()) top.append(contextPicker(header));
  if (state.chat.private) top.append(div("private",icon("CircleDashed",16),"Временный чат"));
  const connection = state.starting ? "Запуск…" : state.unavailable ? "Перезапустить" :
    isLocal() ? (state.local.available && state.local.models.includes(prefs.model) ? "Qwen локально" : "Настроить Qwen") :
    state.status.connected ? "OpenAI" : "Подключить OpenAI";
  const ready = !state.unavailable && (isLocal() ? state.local.available && state.local.models.includes(prefs.model) : state.status.connected);
  const connect = btn(connection, ready ? null : state.unavailable ? "RefreshCw" : "Plug", () => config(), "connect");
  if (ready) {
    connect.prepend(h("i","dot"));
    connect.title = isLocal() ? "Локальная модель готова. Открыть настройки" : "Ключ сохранён. Открыть настройки";
  }
  connect.disabled = state.starting;
  const theme = prefs.theme === "light";
  top.append(div("row push", connect,
    tool(theme ? "Тёмная тема" : "Светлая тема", theme ? "Moon" : "Sun", () => {
      prefs.theme = theme ? "dark" : "light";
      applyPrefs();
      header();
    })));
}

function renderSidebar() {
  const offset = sidebar.querySelector(".recent")?.scrollTop || 0;
  const fold = tool(prefs.collapsed ? "Развернуть меню" : "Свернуть меню", "PanelLeft", () => {
    prefs.collapsed = !prefs.collapsed;
    applyPrefs();
    renderSidebar();
    resize();
  }, "fold");
  const brand = div("brand",mark(),h("strong","","Маления"),fold);
  const recent = div("recent");
  const ordered = state.entries.slice().sort((a,b) => b.updated - a.updated);
  for (const pinned of [true,false]) {
    const group = ordered.filter(c => c.pinned === pinned);
    if (!group.length && pinned) continue;
    recent.append(h("h3","group-label",pinned ? "Закреплённые" : "Недавние"));
    if (!group.length) recent.append(h("p","empty-list", "Здесь появятся ваши чаты"));
    for (const c of group.slice(0,40)) {
      const row = btn("",null,() => openChat(c.id),"chat-title");
      row.append(h("span","ellipsis",c.title));
      row.title = c.title;
      const more = tool("Действия с чатом", "Ellipsis", () => popup(more,
        btn(c.pinned ? "Открепить" : "Закрепить",c.pinned ? "PinOff" : "Pin", async () => {
          const chat = await getChat(c.id);
          if (chat) { chat.pinned = !chat.pinned; await persist(chat); }
        }),
        btn("Переименовать","Pencil",() => rename(c)),
        btn("Удалить","Trash2",() => removeChat(c),"btn plain-danger")
      ),"more");
      recent.append(div("chat-row"+(c.id === state.chat.id ? " current" : ""),row,more));
    }
    if (group.length > 40) recent.append(btn("Все чаты", "Search", search, "link"));
  }
  const action = (name, glyph, fn, css = "nav") => {
    const button = btn("",glyph,fn,css);
    button.append(h("span","",name));
    button.title = name;
    button.setAttribute("aria-label",name);
    return button;
  };
  const lookup = action("Поиск чатов","Search",search);
  lookup.append(h("kbd","","Ctrl K"));
  const {spent,budget} = state.status;
  const meter = h("progress");
  meter.max = budget;
  meter.value = spent;
  const costs = btn("",null,() => config("usage"),"costs");
  costs.append(div("row",icon("Wallet",17),"Бюджет API",icon("ChevronRight",14)),
    meter,div("cost-text",h("b","",money(spent)), " из $"+budget));
  sidebar.replaceChildren(brand,action("Новый чат","Plus", () => switchChat(history.newChat()),"new-chat"),
    lookup,action("Инструкции","BookOpen",() => library(state,refresh)),
    action("Временный чат","CircleDashed",() => switchChat(history.newChat(true))),
    recent,costs,action("Настройки","Settings",() => config()));
  recent.scrollTop = offset;
}
function search() {
  const q = input("Поиск по названию", "search");
  q.autofocus = true;
  const list = div("search-list");
  let limit = 30;
  function show() {
    const items = state.entries.filter(c => c.title.toLowerCase().includes(q.value.toLowerCase().trim()))
      .sort((a,b) => b.updated - a.updated);
    list.replaceChildren(...items.slice(0,limit).map(c => {
      const row = btn("", c.pinned ? "Pin" : "MessageSquare", () => { closeDialog(); openChat(c.id); }, "skill-row");
      row.append(h("span","ellipsis",c.title), h("small", "muted", new Date(c.updated).toLocaleDateString("ru-RU")));
      return row;
    }));
    if (!items.length) list.append(h("p","muted","Чаты не найдены"));
    if (items.length > limit) list.append(btn("Показать ещё", null, () => { limit += 30; show(); }));
  }
  q.oninput = () => { limit = 30; show(); };
  q.onkeydown = e => { if (e.key === "Enter") list.querySelector("button")?.click(); };
  dialog("Поиск чатов",q,list);
  show();
}
async function getChat(id) {
  if (id === state.chat.id) return state.chat;
  if (state.pending?.chat.id === id) return state.pending.chat;
  try { return await history.read(id); }
  catch { toast("Не удалось открыть переписку."); }
}
async function persist(chat) {
  if (chat.private || !chat.messages.length) return;
  state.entries = [history.summary(chat), ...state.entries.filter(c => c.id !== chat.id)];
  renderSidebar();
  try { await history.write(chat); }
  catch { toast("История доступна только до закрытия приложения."); }
}
async function rename(c) {
  const name = input("Название", "text", c.title);
  name.maxLength = 100;
  name.autofocus = true;
  const save = btn("Сохранить", "Check", async () => {
    if (!name.value.trim()) return;
    const chat = await getChat(c.id);
    if (chat) { chat.title = name.value.trim(); closeDialog(); await persist(chat); }
  },"btn primary");
  name.onkeydown = e => { if (e.key === "Enter") save.click(); };
  dialog("Название чата",name,div("actions",save));
  name.select();
}
function removeChat(c) {
  if (state.pending?.chat.id === c.id) return toast("Сначала остановите ответ в этом чате.");
  confirmDialog("Удалить чат?", "«"+c.title+"» исчезнет из истории на этом устройстве.", "Удалить", async () => {
    await history.write(c, true);
    state.entries = state.entries.filter(entry => entry.id !== c.id);
    if (state.chat.id === c.id) switchChat(history.newChat());
    drafts.delete(c.id);
    renderSidebar();
  });
}
async function openChat(id) {
  const chat = await getChat(id);
  if (chat) switchChat(chat);
}
function switchChat(chat) {
  if (state.chat.id === chat.id) return;
  if (!state.chat.private && !state.chat.messages.length && (field.value.trim() || file)) {
    return confirmDialog("Закрыть черновик?", "Текст и вложение ещё не отправлены. При переходе они исчезнут.", "Закрыть", () => activate(chat));
  }
  if (state.chat.private && (state.chat.messages.length || field.value || file)) {
    if (state.pending?.chat === state.chat) return toast("Остановите ответ перед выходом из временного чата.");
    return confirmDialog("Закрыть временный чат?", "Сообщения не сохранятся в истории.", "Закрыть", () => activate(chat));
  }
  activate(chat);
}
function activate(chat) {
  const current = state.chat;
  if (!current.private && current.messages.length && (field.value || file)) drafts.set(current.id,{text:field.value,file});
  else drafts.delete(current.id);
  state.chat = chat;
  visibleTurns = 60;
  field.value = drafts.get(chat.id)?.text || "";
  file = drafts.get(chat.id)?.file || null;
  problem.replaceChildren();
  refresh();
  renderChat();
  field.focus();
}

function resize() {
  field.style.height = "auto";
  field.style.height = Math.min(field.scrollHeight, Math.max(100,innerHeight*.19))+"px";
  const send = tools.querySelector(".send");
  if (send) send.disabled = Boolean(state.pending || (!field.value.trim() && !file));
}
function controls() {
  const skill = activeSkill();
  chips.replaceChildren();
  if (skill) chips.append(div("chip",icon("BookOpen",15), h("span","ellipsis",skill.title),
    tool("Убрать инструкцию","X",() => { state.chat.skillId = null; controls(); persist(state.chat); })));
  if (file) chips.append(div("chip",icon("FileText",15), h("span","ellipsis",file.name),
    tool("Убрать файл","X",() => {file = null; controls();})));
  const attachment = tool("Прикрепить текстовый файл", "Paperclip", () => selectFile.click());
  const choose = btn("Инструкция", "BookOpen", () => library(state,refresh), "choose");
  const turn = state.pending;
  const action = turn?.chat === state.chat ?
    tool("Остановить ответ","Square",stop,"stop") : tool("Отправить","ArrowUp",send,"send");
  if (turn?.stopped && turn.chat === state.chat) action.disabled = true;
  tools.replaceChildren(attachment, div("spacer"), choose);
  if (turn && turn.chat !== state.chat) {
    tools.append(btn("Ожидаем ответ","LoaderCircle",() => switchChat(turn.chat),"link push"));
  } else if (state.chat.private) tools.append(h("small","muted push","Без сохранения"));
  else tools.append(h("span","push"));
  tools.append(action);
  resize();
}
selectFile.onchange = async () => {
  const selected = selectFile.files?.[0];
  selectFile.value = "";
  if (!selected) return;
  const chat = state.chat;
  if (!/\.(md|txt|csv|tsv|json|log)$/i.test(selected.name) || selected.size > 54000) {
    return toast("Выберите TXT, MD, JSON, LOG, CSV или TSV до 54 КБ.");
  }
  try {
    const text = new TextDecoder("utf-8",{fatal:true}).decode(await selected.arrayBuffer());
    if (!text.trim() || text.includes("\0")) throw new Error();
    if (history.looksLikeKey(text)) return toast("В файле обнаружен ключ API. Удалите его перед отправкой.");
    if (chat === state.chat) {
      file = {text, name:selected.name};
      controls();
      field.focus();
    }
  } catch { toast("Нужен непустой текстовый файл в кодировке UTF-8."); }
};
field.oninput = resize;
field.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
};
window.addEventListener("resize", resize);
window.addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.code === "KeyK" && !document.querySelector("dialog[open]")) {
    e.preventDefault();
    search();
  }
});
function bubble(msg, last) {
  const user = msg.role === "user";
  const body = user ? div("user-bubble",msg.text) : markdown(msg.text);
  const buttons = div("msg-tools", tool("Копировать", "Copy", async () => {
    try { await navigator.clipboard.writeText(msg.text); toast("Скопировано"); }
    catch { toast("Выделите текст и нажмите Ctrl+C."); }
  }), tool("Создать инструкцию","BookmarkPlus",() => library(state,refresh,msg.text)));
  if (last && !user && !state.pending) buttons.append(tool("Новый вариант ответа", "RotateCcw", () => send("retry")));
  const content = div("message-content");
  if (msg.file) content.append(div("file-tag",icon("FileText",15),msg.file.name));
  if (msg.skill) content.append(div("file-tag",icon("BookOpen",14),msg.skill));
  if (!user) {
    const meta = h("small","muted",[msg.auto && "Авто", modelName(msg.model),
      effortName(msg.effort),msg.contextTokens && `${msg.contextTokens/1024}K контекст`].filter(Boolean).join(" · "));
    meta.title = msg.reason || "Модель и глубина рассуждений";
    content.append(div("byline",h("strong","","Маления"),meta,
      msg.calculations > 0 ? div("calculated",icon("Calculator",14),"Расчёт") : null));
  }
  content.append(body,buttons);
  if (msg.failed && !(last && state.pending?.chat === state.chat)) content.append(div("failure",h("span","",msg.error || "Ответ прерван."),
    last && !state.pending ? btn("Повторить","RotateCcw",() => send("retry"),"link") : null));
  return div(user ? "turn user" : "turn answer", user ? null : mark(),content);
}
let visibleTurns = 60;
function renderChat() {
  const chat = state.chat;
  workspace.classList.toggle("talking",chat.messages.length > 0);
  const recent = chat.messages.slice(-visibleTurns);
  transcript.replaceChildren(...recent.map((m,i) => bubble(m,i === recent.length - 1)));
  if (recent.length < chat.messages.length) {
    transcript.prepend(btn("Предыдущие сообщения", null, () => {
      const bottom = transcript.scrollHeight - transcript.scrollTop;
      visibleTurns += 60;
      renderChat();
      transcript.scrollTop = transcript.scrollHeight - bottom;
    }, "btn earlier"));
  }
  if (state.pending?.chat === chat) transcript.append(div("turn pending",mark(),div("dots"),
    state.pending.stopped ? "Останавливаю…" : "Думаю…"));
  if (chat.private && !chat.messages.length) problem.replaceChildren(
    h("span","muted","Переписка исчезнет при выходе. Только запросы к OpenAI учитываются в бюджете."));
  resize();
  transcript.scrollTop = transcript.scrollHeight;
}
function stop() {
  const turn = state.pending;
  if (!turn || turn.stopped) return;
  turn.stopped = true;
  controls();
  renderChat();
  if (turn.local) toast("Локальная генерация завершится, но ответ будет скрыт.");
  else api("cancel",{request_id:turn.id}).catch(() => toast("Запрос уже отправлен. Ответ будет скрыт."));
}
async function send(mode) {
  if (state.pending) return;
  const chat = state.chat;
  const retry = mode === "retry";
  if (!retry && !field.value.trim() && !file) return;
  if (history.looksLikeKey(field.value)) {
    field.value = "";
    resize();
    toast("Ключ вводится только в настройках.");
    return config();
  }
  const local = isLocal();
  if (state.starting || state.unavailable) return config();
  if (local && (!state.local.available || !state.local.models.includes(prefs.model))) return config("local");
  if (!local && !state.status.connected) return config();
  const mismatch = selectionError(state.status);
  if (mismatch) return toast(mismatch);
  const skill = activeSkill();
  const previous = chat.messages.at(-1);
  const msg = retry ? {...(previous.role === "user" ? previous : chat.messages.at(-2))} :
    {role:"user", text:field.value.trim() || "Проанализируй вложение.", file};
  delete msg.failed;
  delete msg.error;
  msg.skill = skill?.title;
  const userMessages = retry ? chat.messages.slice(0, previous.role === "user" ? -1 : -2) : chat.messages;
  const instructions = skill?.instructions || "";
  const historyToSend = [...userMessages,msg];
  let messages;
  try { messages = local ? history.localContext({messages:historyToSend},instructions,localContextSize()) : history.context({messages:historyToSend}, instructions); }
  catch(e) { toast(e.message); return; }
  const turn = {id:crypto.randomUUID(),chat,model:prefs.model,effort:depth(),local,contextTokens:local ? localContextSize() : null};
  state.pending = turn;
  if (!chat.title) chat.title = (field.value.trim() || msg.file?.name || msg.text).replace(/\s+/g," ").slice(0,70);
  if (!retry) {
    chat.messages.push(msg);
    field.value = "";
    file = null;
    drafts.delete(chat.id);
  }
  chat.updated = Date.now();
  problem.replaceChildren();
  msg.failed = true; // Interrupted turns are retriable after reopening the app.
  if (!retry) persist(chat);
  controls();
  renderChat();
  if (messages.length < historyToSend.filter(m => !m.failed || m === msg).length)
    toast("Для этого запроса использована только последняя часть чата.");
  try {
    let answer,calculations=0,model,effort,reason,contextTokens;
    if (turn.local) {
      const result = await invoke("chat_ai",{model:turn.model,messages,useKnowledge:false,knowledgeOnly:false,useWeb:false,
        reasoningMode:reasoningMode(turn.effort),contextTokens:turn.contextTokens});
      answer = result.message.content;
      model = result.model;
      effort = result.reasoning_used ? "high" : "none";
      reason = "Локальный Qwen · без OpenAI API";
      contextTokens = result.context_tokens;
    } else {
      const result = await api("chat",{model:turn.model,effort:turn.effort,request_id:turn.id,instructions,messages});
      const {answer:a,calculations:c,model:m,effort:e,reason:r,...status} = result;
      answer=a; calculations=c; model=m; effort=e; reason=r;
      state.status = status;
    }
    if (turn.stopped) throw new Error("Ответ остановлен.");
    delete msg.failed;
    chat.messages = [...historyToSend,{role:"assistant",text:answer,model,effort,reason,
      auto:turn.model === "auto",calculations,contextTokens}];
  } catch(e) {
    const error = turn.stopped ? "Ответ остановлен." : String(e);
    if (retry && previous.role === "assistant") toast(error);
    else {
      msg.error = error;
      chat.messages = historyToSend;
    }
    try { if (turn.local) state.local = await invoke("get_ai_status"); else state.status = await api("status"); } catch { if (!turn.local) state.unavailable = true; }
  } finally {
    state.pending = null;
    persist(chat);
    refresh();
    renderChat();
  }
}

async function start(retry) {
  state.starting = true;
  state.unavailable = false;
  refresh();
  problem.replaceChildren();
  try {
    if (retry) await invoke("start_agent");
    for (let i=0; ; i++) {
      try { state.status = await api("status"); break; }
      catch (e) {
        if (i >= 31) throw e;
        await new Promise(resolve => setTimeout(resolve,250));
      }
    }
    try { state.local = await invoke("get_ai_status"); } catch { state.local = {available:false,models:[]}; }
    const {skills} = await invoke("get_skills");
    state.skills = skills.filter(item => !(item.builtin && item.id === "order-review"))
      .sort((a,b) => Number(a.builtin) - Number(b.builtin));
    if (state.status.connected && state.status.available_models == null) {
      try { state.status = await api("check",{model:"auto"}); }
      catch { toast("Не удалось проверить доступ к моделям. Обновите список в настройках."); }
    }
  } catch {
    state.unavailable = true;
    problem.replaceChildren(h("span","error","Локальный агент недоступен. Перезапустите его кнопкой вверху."));
  } finally { state.starting = false; refresh(); }
}
history.connect().then(entries => {
  const loaded = entries.filter(c => !state.entries.some(o => o.id === c.id));
  state.entries.push(...loaded);
  renderSidebar();
}).catch(() => toast("История на диске недоступна. Чаты сохранятся только до закрытия приложения."));
renderChat();
start(false);
