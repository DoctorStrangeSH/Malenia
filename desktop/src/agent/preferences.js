import {invoke} from "@tauri-apps/api/core";
import {h, div, icon, input, btn, tool, popup, dialog, closeDialog, confirmDialog, toast} from "./ui.js";

const models = {
  auto: ["Авто", "Подбор под задачу и бюджет", "Sparkles"],
  "gpt-6.2-sol": ["GPT-6.2 Sol", "Анализ, код и повседневные задачи", "ChartColumn"],
  "gpt-6-luna": ["GPT-6 Luna", "Быстрые ответы и сводки", "Zap"],
  "gpt-6.1-terra": ["GPT-6.1 Terra", "Письма, редактура и перевод", "Feather"],
  "gpt-6.3-astra": ["GPT-6.3 Astra", "Сложные задачи и исследования", "Lightbulb"],
  "gpt-5.4-mini": ["GPT-5.4 mini", "Короткие задачи и обработка данных", "ListChecks"],
  "gpt-5.4": ["GPT-5.4", "Анализ и программирование", "BookOpen"]
};
const localModels = {
  "qwen2.5:0.5b":["Qwen 2.5 · 0.5B", "Минимум памяти", "Zap"],
  "qwen3:4b":["Qwen 3 · 4B", "Для повседневных задач · 2.5 ГБ модели", "Feather"],
  "qwen3:8b":["Qwen 3 · 8B", "Баланс качества · 5.2 ГБ модели", "ChartColumn"],
  "qwen3:14b":["Qwen 3 · 14B", "Сложные задачи · 9.3 ГБ модели", "Lightbulb"]
};
export const isLocal = (id = prefs.model) => Object.hasOwn(localModels,id);
const contextSizes = id => id === "qwen2.5:0.5b" ? [2048,4096,8192] : [4096,8192,16384,32768];
export const localContextSize = (id = prefs.model) => prefs.contexts[id] || (id === "qwen2.5:0.5b" ? 4096 : 8192);
export const reasoningMode = level => level === "high" ? "deep" : level === "auto" ? "auto" : "fast";
const levels = {
  auto:"Авто", none:"Без рассуждений", low:"Низкая", medium:"Средняя",
  high:"Высокая", xhigh:"Очень высокая", max:"Максимальная"
};
export const modelName = id => models[id]?.[0] || localModels[id]?.[0] || id;
export const effortName = id => levels[id];
export const depth = () => prefs.depths[prefs.model] || "auto";
export function money(value) {
  return "$" + value.toLocaleString("ru-RU", {minimumFractionDigits:2,
    maximumFractionDigits:value > 0 && value < .01 ? 5 : 2});
}
export const api = (action, payload = {}) => invoke("openai_action", {action, payload});
export const prefs = {theme:"light", model:"auto", depths:{}, contexts:{}, collapsed:false};
try {
  const saved = JSON.parse(localStorage.getItem("malenia:preferences"));
  // Older releases persisted their factory default even without an explicit choice.
  if (saved?.depths && (Object.hasOwn(models, saved.model) || isLocal(saved.model))) {
    prefs.model = saved.model;
    for (const id of [...Object.keys(models),...Object.keys(localModels)]) {
      if (Object.hasOwn(levels, saved.depths[id])) prefs.depths[id] = saved.depths[id];
    }
  }
  for (const id of Object.keys(localModels)) {
    if (contextSizes(id).includes(saved?.contexts?.[id])) prefs.contexts[id] = saved.contexts[id];
  }
  if (saved?.theme === "dark") prefs.theme = "dark";
  prefs.collapsed = saved?.collapsed === true;
} catch { /* Defaults also work when storage is disabled. */ }
export function applyPrefs() {
  document.documentElement.dataset.theme = prefs.theme;
  document.getElementById("root").classList.toggle("collapsed", prefs.collapsed);
  try { localStorage.setItem("malenia:preferences", JSON.stringify(prefs)); } catch {}
}

const hasAccess = (a,id) => a.available_models == null || a.available_models.includes(id);
function supports(a,level) {
  if (isLocal()) return level === "auto" || level === "none" || (level === "high" && prefs.model.startsWith("qwen3:"));
  return level === "auto" || a.models?.some(m => (prefs.model === "auto" ? hasAccess(a,m.id) :
    m.id === prefs.model) && m.efforts.includes(level));
}
export function selectionError(a) {
  if (isLocal()) return "";
  if (a.available_models?.length === 0) return "Нет доступных моделей. Проверьте ключ в настройках.";
  if (prefs.model !== "auto" && !hasAccess(a,prefs.model))
    return "Модель недоступна для этого ключа. Выберите другую модель или «Авто».";
  if (!supports(a,depth())) return "С этой глубиной нет доступных моделей. Измените глубину рассуждений.";
  return "";
}

function selected(row, active) {
  row.setAttribute("aria-pressed", String(active));
  if (active) row.append(icon("Check",16));
  return row;
}
export function modelPicker(state, change) {
  const a = state.status;
  const button = btn(modelName(prefs.model), prefs.model === "auto" ? "Sparkles" : null, () => {
    const choices = Object.entries(models).map(([id,[name,description,glyph]]) => {
      const row = btn("", glyph, () => {
        prefs.model = id;
        applyPrefs();
        change();
      }, "model-option");
      row.dataset.model = id;
      row.disabled = id !== "auto" && !hasAccess(a,id);
      const data = a.models?.find(m => m.id === id);
      row.append(div("", h("strong","",name), h("small", "muted",
        row.disabled ? "Нет доступа у этого ключа" : description)));
      if (data) row.title = "За миллион токенов — " + money(data.input_price) + " на входе и " +
        money(data.output_price) + " на выходе";
      return selected(row,id === prefs.model);
    });
    const localChoices = Object.entries(localModels).map(([id,[name,description,glyph]]) => {
      const installed = state.local?.models?.includes(id);
      const row = btn("", glyph, () => { prefs.model = id; applyPrefs(); change(); }, "model-option");
      row.dataset.model = id;
      row.append(div("", h("strong","",name), h("small","muted",installed ? "Установлена · локально" : description)));
      return selected(row,id === prefs.model);
    });
    popup(button, h("div","picker-label","OpenAI · API"), ...choices,
      h("div","picker-label","Qwen · локально, без ключа"), ...localChoices);
  }, "model-btn");
  button.append(icon("ChevronDown", 16));
  button.title = "Выбрать модель";
  button.disabled = !a.models;
  if (!isLocal() && prefs.model !== "auto" && !hasAccess(a,prefs.model)) button.classList.add("error");
  return button;
}

export function effortPicker(state, change) {
  const a = state.status;
  const button = btn("", "Settings2", () => {
    const choices = Object.entries(levels).filter(([level]) => supports(a,level)).map(([level,label]) => {
      const row = btn(label, null, () => {
        prefs.depths[prefs.model] = level;
        applyPrefs();
        change();
      }, "effort-option");
      row.dataset.effort = level;
      return selected(row,level === depth());
    });
    popup(button, h("div","picker-label","Глубина рассуждений"), ...choices,
      h("p","picker-hint","Чем глубже анализ, тем больше времени и токенов он может занять."));
  }, "effort-btn");
  button.title = "Глубина рассуждений";
  button.setAttribute("aria-label",button.title + " · " + effortName(depth()));
  button.append(h("span","depth-prefix","Глубина ·"), effortName(depth()), icon("ChevronDown",15));
  button.disabled = !a.models;
  if (a.models && !supports(a,depth())) button.classList.add("error");
  return button;
}

export function contextPicker(change) {
  const button = btn(`Контекст ${localContextSize()/1024}K`, null, () => {
    popup(button,h("div","picker-label","Контекст Qwen · токены"), ...contextSizes(prefs.model).map(size => {
      const row = btn(`${size/1024}K`,null,() => { prefs.contexts[prefs.model] = size; applyPrefs(); change(); },"effort-option");
      row.dataset.context = String(size);
      return selected(row,size === localContextSize());
    }),h("p","picker-hint","Больший контекст требует больше ОЗУ/видеопамяти. Для слабого ПК начните с 4K."));
  },"effort-btn context-btn");
  button.append(icon("ChevronDown",15));
  button.title = "Размер контекста Qwen";
  return button;
}

function external(label, url) {
  const link = btn(label, null, async () => {
    try { await invoke("open_search_source", {url}); }
    catch { link.textContent = url; link.style.userSelect = "text"; }
  }, "link");
  link.append(icon("ArrowUpRight",15));
  return link;
}

export function settings(state, refresh, tab = "key") {
  const tabs = div("tabs", ...[["key","Ключ API"], ["usage","Бюджет"], ["local","Локальный ИИ"]].map(([id, label]) =>
    btn(label, null, () => settings(state, refresh, id), tab === id ? "active" : "")));
  const error = div("error");
  error.setAttribute("role","alert");
  const content = div("prefs");
  const a = state.status;
  async function perform(action, payload, message, done = false) {
    const buttons = [...content.querySelectorAll("button,input"), ...tabs.querySelectorAll("button")];
    buttons.forEach(b => b.disabled = true);
    error.textContent = "Подождите…";
    try {
      state.status = await api(action, payload);
      refresh();
      if (content.isConnected) {
        if (done) closeDialog();
        else settings(state, refresh, tab);
      }
      toast(message);
    } catch (e) {
      buttons.forEach(b => b.disabled = false);
      error.textContent = String(e);
      if (!content.isConnected) toast(String(e));
    }
  }

  if (tab === "local") {
    const model = isLocal() ? prefs.model : "qwen3:4b";
    const ready = state.local?.available && state.local.models?.includes(model);
    const info = h("p","muted",ready ? "Модель установлена и доступна." : "Для работы нужна локальная модель Ollama.");
    const setup = btn(ready ? "Обновить список моделей" : "Подготовить и скачать модель", "RefreshCw", async () => {
      if (state.localInstalling) return;
      state.localInstalling = true;
      setup.disabled = true;
      info.textContent = "Проверяем движок и выбранную модель… Если требуется загрузка, не закрывайте окно.";
      try {
        if (!ready) {
          await invoke("start_local_ai");
          state.local = await invoke("get_ai_status");
          if (!state.local.models?.includes(model)) {
            info.textContent = "Скачиваем модель. Это может занять несколько минут…";
            await invoke("install_sherlock", {model});
          }
        }
        state.local = await invoke("get_ai_status");
        if (!state.local.available || !state.local.models.includes(model)) throw new Error("Модель ещё недоступна.");
        prefs.model = model;
        applyPrefs();
        refresh();
        if (info.isConnected) closeDialog();
        toast("Локальная модель готова");
      } catch (e) { info.textContent = String(e); }
      finally { state.localInstalling = false; setup.disabled = false; }
    },"btn primary");
    if (state.localInstalling) { setup.disabled = true; info.textContent = "Установка уже выполняется. Дождитесь окончания и откройте настройки снова."; }
    content.append(h("h3","",modelName(model)),info,
      h("p","muted","Qwen работает без API-ключа, не отправляет чат в OpenAI и не расходует его бюджет. Скачивание требует интернета и свободного места. Размер контекста выбирается вверху чата. При переключении на OpenAI в том же чате часть его истории может быть отправлена в API. Для приватного диалога оставайтесь на Qwen или создайте новый чат."),
      h("p","muted","Для 16K/32K и моделей 8B/14B требуется больше памяти; при нехватке уменьшите контекст."),
      div("actions",setup));
  } else if (tab === "usage") {
    const limit = input("Бюджет в долларах", "number", String(a.budget));
    Object.assign(limit, {min:"1", max:"10000", step:"1"});
    const progress = h("progress");
    progress.max = a.budget;
    progress.value = a.spent;
    const save = btn("Сохранить", "Check", () => {
      if (limit.reportValidity()) perform("budget", {budget:Number(limit.value)}, "Бюджет сохранён");
    }, "btn primary");
    content.append(
      h("h3","","Расходы Малении на этом компьютере"),
      div("total", money(a.spent), h("span","muted"," из $"+a.budget)), progress,
      h("p","muted", "Запросов — "+a.requests+". Входящих токенов — "+a.input_tokens.toLocaleString("ru-RU")+
        ", исходящих — "+a.output_tokens.toLocaleString("ru-RU")+"."),
      h("label","field","Лимит расходов, $",div("row",limit,save)),
      h("p","muted","Расчёт по данным ответов API для всех ключей на этом устройстве. При риске превысить лимит Маления остановит новые запросы. Другие приложения и потерянные ответы в сумму не входят."),
      external("Посмотреть расходы в OpenAI", "https://platform.openai.com/usage")
    );
  } else {
    const key = input("sk-…", "password");
    key.maxLength = 2048;
    key.setAttribute("aria-label", "Ключ OpenAI API");
    key.autocomplete = "new-password";
    const visibility = tool("Показать ключ", "Eye", () => {
      const visible = key.type === "password";
      key.type = visible ? "text" : "password";
      visibility.replaceChildren(icon(visible ? "EyeOff" : "Eye"));
      visibility.title = visible ? "Скрыть ключ" : "Показать ключ";
      visibility.setAttribute("aria-label", visibility.title);
    });
    const save = btn("Проверить и сохранить", "KeyRound", () => {
      const value = key.value.trim();
      key.value = "";
      if (!value) { error.textContent = "Вставьте ключ API."; return; }
      perform("save", {key:value, model:"auto"}, "Ключ проверен и сохранён", true);
    }, "btn primary");
    key.onkeydown = e => { if (e.key === "Enter") save.click(); };
    content.append(h("h3","","OpenAI"));
    if (a.connected) {
      const count = a.available_models?.length;
      const access = count == null ? "Обновите список, чтобы проверить доступ к моделям." :
        "Доступно моделей — " + count + " из " + a.models.length;
      content.append(div("verified", icon("ShieldCheck"), "Ключ сохранён в Windows"),
        h("p",count === 0 ? "error" : "muted",access),
        div("row", btn("Обновить список", "RefreshCw", () =>
          perform("check", {model:"auto"}, "Список моделей обновлён")),
        btn("Удалить ключ", "Trash2", () =>
          confirmDialog("Удалить ключ?", "Ключ исчезнет с этого компьютера. Чаты и счётчик расходов сохранятся.",
            "Удалить", async () => {
              state.status = await api("remove");
              refresh();
              if (document.querySelector(".dialog[open] .danger")) settings(state, refresh);
              toast("Ключ удалён");
            }), "btn plain-danger")));
    } else key.autofocus = true;
    content.append(h("label","field", a.connected ? "Заменить ключ API" : "Ключ OpenAI API",div("secret",key,visibility)),
      external("Создать ключ в OpenAI", "https://platform.openai.com/api-keys"),
      h("p","muted","Ключу нужен доступ к списку моделей и созданию ответов. Ключ хранится в диспетчере учётных данных Windows. При отправке в OpenAI передаются сообщение, вложение, выбранная инструкция и недавние сообщения этого чата."),
      div("actions",save));
  }
  dialog("Настройки", tabs, content, error);
}
