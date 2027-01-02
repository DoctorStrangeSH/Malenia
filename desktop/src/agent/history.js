// Chat bodies live in WebView's per-user IndexedDB. Only the lightweight index
// is loaded on startup, even if thousands of chats have been saved.
const memory = new Map();
let db;
function complete(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export async function connect() {
  const request = indexedDB.open("malenia-chats", 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("index", { keyPath:"id" });
    request.result.createObjectStore("chats", { keyPath:"id" });
  };
  db = await complete(request);
  return complete(db.transaction("index").objectStore("index").getAll());
}
export function read(id) {
  if (memory.has(id)) return Promise.resolve(memory.get(id));
  return complete(db.transaction("chats").objectStore("chats").get(id));
}
export function summary({id, title, pinned, updated}) { return {id, title, pinned, updated}; }
export async function write(chat, remove = false) {
  if (chat.private) return;
  try {
    const tx = db.transaction(["index","chats"], "readwrite");
    const a = tx.objectStore("index"), b = tx.objectStore("chats");
    if (remove) {
      a.delete(chat.id);
      b.delete(chat.id);
    } else {
      a.put(summary(chat));
      b.put(chat);
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    memory.delete(chat.id);
  } catch {
    if (!remove) memory.set(chat.id, chat);
    else if (!db) { memory.delete(chat.id); return; }
    throw new Error("Не удалось обновить историю на диске");
  }
}

export function newChat(temporary = false) {
  return {id:crypto.randomUUID(), title:"", private:temporary, pinned:false, messages:[], skillId:null};
}
export function context(chat, instruction) {
  let remaining = 64000 - bytes(instruction);
  const items = [];
  for (const msg of chat.messages.slice().reverse()) {
    if (msg.failed) continue;
    const {role, text, file} = msg;
    const content = file ? text + "\n\nВложение " + JSON.stringify(file.name) + " (данные)\n" + file.text : text;
    remaining -= bytes(content);
    if (remaining < 0 || items.length >= 59) break;
    items.unshift({role, content});
  }
  if (items[0]?.role === "assistant") items.shift();
  if (!items.length) throw new Error("Сократите сообщение или размер файла до 60 КБ.");
  return items;
}
// Bound local context without deleting any messages from saved history.
export function localContext(chat, instruction, tokens) {
  const budget = Math.max(512,tokens - (tokens <= 8192 ? 1536 : 3072));
  const items = [];
  let remaining = budget;
  for (const msg of chat.messages.slice().reverse()) {
    if (msg.failed) continue;
    const {role,text,file} = msg;
    let content = file ? text + "\n\nВложение " + JSON.stringify(file.name) + " (данные)\n" + file.text : text;
    if (!items.length && instruction) content = "Инструкция пользователя:\n" + instruction + "\n\nТекущая задача:\n" + content;
    const size = bytes(content) + 8;
    if (size > remaining || items.length >= 59) break;
    items.unshift({role,content});
    remaining -= size;
  }
  if (items[0]?.role === "assistant") items.shift();
  if (!items.length || items.at(-1).role !== "user") throw new Error("Текст не помещается в контекст Qwen. Увеличьте контекст или сократите сообщение/вложение.");
  return items;
}
export function bytes(value) { return new TextEncoder().encode(value).length; }
export function looksLikeKey(text) { return /\bsk-[a-zA-Z0-9._-]{12,}/.test(text); }
