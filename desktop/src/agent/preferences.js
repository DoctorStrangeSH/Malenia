import {invoke} from "@tauri-apps/api/core";
import {h, div, icon, input, btn, tool, popup, dialog, closeDialog, confirmDialog, toast} from "./ui.js";

export const models = {
  "gpt-5.4-mini": ["GPT-5.4 mini", "Повседневные задачи", "Zap"],
  "gpt-5.4": ["GPT-5.4", "Сложный анализ и код", "Sparkles"]
};
export function money(value) {
  return "$" + value.toLocaleString("ru-RU", {minimumFractionDigits:2,
    maximumFractionDigits:value > 0 && value < .01 ? 5 : 2});
}
export const api = (action, payload = {}) => invoke("openai_action", {action, payload});
export const prefs = {theme:"light", model:"gpt-5.4-mini", collapsed:false};
try {
  const saved = JSON.parse(localStorage.getItem("malenia:preferences"));
  if (Object.hasOwn(models, saved?.model)) prefs.model = saved.model;
  if (saved?.theme === "dark") prefs.theme = "dark";
  prefs.collapsed = saved?.collapsed === true;
} catch { /* Defaults also work when storage is disabled. */ }
export function applyPrefs() {
  document.documentElement.dataset.theme = prefs.theme;
  document.getElementById("root").classList.toggle("collapsed", prefs.collapsed);
  try { localStorage.setItem("malenia:preferences", JSON.stringify(prefs)); } catch {}
}

export function modelPicker(change) {
  const button = btn(models[prefs.model][0], null, () => {
    popup(button, ...Object.entries(models).map(([id, [name, description, glyph]]) => {
      const row = btn("", glyph, () => {
        prefs.model = id;
        applyPrefs();
        change();
      }, "model-option");
      row.append(div("", h("strong","",name), h("small", "muted", description)));
      if (id === prefs.model) row.append(icon("Check"));
      return row;
    }));
  }, "model-btn");
  button.append(icon("ChevronDown", 16));
  button.title = "Выбрать модель";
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
  const tabs = div("tabs", ...[["key","Ключ API"], ["usage","Бюджет"]].map(([id, label]) =>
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

  if (tab === "usage") {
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
      perform("save", {key:value, model:prefs.model}, "Ключ проверен и сохранён", true);
    }, "btn primary");
    key.onkeydown = e => { if (e.key === "Enter") save.click(); };
    content.append(div("row between", h("h3","","OpenAI"), modelPicker(() => {
      refresh();
      const model = content.querySelector(".model-btn");
      model.firstChild.textContent = models[prefs.model][0];
    })));
    if (a.connected) {
      content.append(div("verified", icon("ShieldCheck"), "Ключ сохранён в Windows"),
        div("row", btn("Проверить доступ", "RefreshCw", () =>
          perform("check", {model:prefs.model}, "Доступ к модели подтверждён")),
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
      h("p","muted","Ключ хранится в диспетчере учётных данных Windows. При отправке в OpenAI передаются сообщение, вложение, выбранная инструкция и недавние сообщения этого чата."),
      div("actions",save));
  }
  dialog("Настройки", tabs, content, error);
}
