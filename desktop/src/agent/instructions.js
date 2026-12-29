import {invoke} from "@tauri-apps/api/core";
import {h, div, input, icon, btn, tool, dialog, closeDialog, confirmDialog, toast} from "./ui.js";
import {looksLikeKey} from "./history.js";

export function library(state, refresh, draftText) {
  let page = 0;
  const query = input("Поиск по названию или тексту", "search");
  query.autofocus = true;
  const list = div("library");
  const actions = div("row between");
  const SIZE = 8;
  function update() {
    const term = query.value.toLocaleLowerCase("ru").trim();
    const matches = state.skills.filter(i =>
      [i.title,i.instructions,i.description,i.terms].join(" ").toLocaleLowerCase("ru").includes(term));
    const last = Math.max(0, Math.ceil(matches.length / SIZE)-1);
    page = Math.max(0, Math.min(last, page));
    list.replaceChildren(...matches.slice(page*SIZE,page*SIZE+SIZE).map(i => {
      const row = btn("", "FileText", () => detail(i), "skill-row");
      row.append(h("span","ellipsis",i.title), h("small", "muted",
        i.builtin ? "Встроенная" : i.status === "draft" ? "Черновик" : "Моя"), icon("ChevronRight",15));
      return row;
    }));
    if (!matches.length) list.append(h("p","muted","Ничего не найдено"));
    const prev = tool("Назад", "ChevronLeft", () => { page--; update(); });
    const next = tool("Далее", "ChevronRight", () => { page++; update(); });
    prev.disabled = page === 0;
    next.disabled = page === last;
    actions.replaceChildren(btn("Создать","Plus", () => editor(), "btn primary"),
      last > 0 ? div("row", prev, h("small","muted",(page+1)+" / "+(last+1)), next) : "");
  }
  query.oninput = () => { page = 0; update(); };
  function show() {
    dialog("Инструкции",query,list,actions);
    update();
  }
  async function change(action, payload) {
    const result = await invoke("skill_action", {action, payload});
    const id = result.skill?.id || payload.id;
    state.skills = state.skills.filter(s => s.id !== id);
    if (result.skill) state.skills.unshift(result.skill);
    if (action === "delete" && state.chat.skillId === id) state.chat.skillId = null;
    refresh();
    return result.skill;
  }
  function apply(item) {
    state.chat.skillId = item.id;
    closeDialog();
    refresh();
    document.querySelector("#message").focus();
  }
  function detail(item) {
    const approved = item.status === "approved";
    const error = div("error");
    const use = btn(approved ? "Применить в чате" : "Подтвердить", "Check", async () => {
      if (approved) return apply(item);
      try { detail(await change("approve",{id:item.id})); }
      catch { error.textContent = "Не удалось подтвердить инструкцию."; }
    }, "btn primary");
    const actions = div("row", tool("К списку","ChevronLeft",show));
    if (!item.builtin) actions.append(
      tool("Изменить","Pencil",() => editor(item)),
      tool("Удалить инструкцию","Trash2",() =>
        confirmDialog("Удалить инструкцию?", item.title, "Удалить", async () => {
          await change("delete", {id:item.id});
          show();
        })));
    use.classList.add("push");
    actions.append(use);
    dialog(item.title, h("p", "instruction-text", item.instructions), error, actions);
  }
  function editor(item, text = "") {
    const title = input("Название", "text", item?.title || "");
    title.maxLength = 80;
    title.autofocus = true;
    const steps = h("textarea","input");
    Object.assign(steps, {maxLength:1600, value:item?.instructions || text.slice(0,1600), rows:8,
      placeholder:"Как Малении выполнить задачу? Укажите шаги и формат ответа."});
    const error = div("error", text.length > 1600 ? "Перенесены первые 1600 символов. Проверьте текст." : "");
    const save = btn(item ? "Сохранить" : "Сохранить черновик", "Check", async () => {
      const data = {title:title.value.trim(), instructions:steps.value.trim()};
      if (!data.title || !data.instructions) { error.textContent = "Заполните оба поля."; return; }
      if (looksLikeKey(data.title+data.instructions)) {error.textContent = "Уберите ключ API из инструкции.";return;}
      save.disabled = true;
      try {
        const saved = item ? await change("edit", {...data, id:item.id}) :
          await change("draft", {...data, request_id:crypto.randomUUID(),
            description:data.instructions.slice(0,200), terms:data.title});
        if (save.isConnected) detail(saved);
      } catch { save.disabled = false; error.textContent = "Не удалось сохранить. Проверьте текст и подключение к агенту."; }
    }, "btn primary");
    dialog(item ? "Изменить инструкцию" : "Новая инструкция", h("label","field","Название",title),
      h("label","field","Инструкция",steps), error, div("actions", btn("Отмена",null,show), save));
  }
  if (state.starting) return toast("Маления запускается…");
  if (state.unavailable) return toast("Перезапустите локальный агент.");
  if (draftText) editor(null, draftText);
  else show();
}
