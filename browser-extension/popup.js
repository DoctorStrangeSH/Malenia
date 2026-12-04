const HOST_NAME = "com.malenia.browser";
const RESPONSE_TIMEOUT_MS = 5000;
const statusNode = document.getElementById("status");
const shareButton = document.getElementById("share");
const shareAllButton = document.getElementById("shareAll");
const retryButton = document.getElementById("retry");
const inspectButton = document.getElementById("inspect");
const auditStatus = document.getElementById("auditStatus");
let busy = false;
let connected = false;
let sharedReadSupported = false;
const SHARED_READ_KEY = "maleniaSharedRead";


function setStatus(message, kind = "") {
  statusNode.textContent = message;
  statusNode.className = "status" + (kind ? " " + kind : "");
}

function updateButtons() {
  shareButton.disabled = busy || !connected;
  shareAllButton.disabled = busy || !connected;
  inspectButton.disabled = busy || !connected;
  retryButton.disabled = busy;
  retryButton.textContent = connected ? "Проверить соединение" : "Повторить подключение";
}

function bridgeError(code) {
  const error = new Error(code);
  error.bridgeCode = code;
  return error;
}

function diagnostic(error, sharing = false) {
  switch (error.bridgeCode) {
    case "not_found": return "Маления не найдена. Откройте приложение Маления на этом компьютере и нажмите «Проверить снова».";
    case "forbidden": return "Браузер запретил подключение. Откройте приложение Маления — расширение подключится к нему напрямую.";
    case "app_closed": return "Маления не запущена. Откройте приложение Маления на этом компьютере и нажмите «Проверить снова».";
    case "timeout": return sharing
      ? "Ответ не получен за 5 секунд. Вкладка могла сохраниться — проверьте раздел «Браузер» в Malenia перед повторной передачей."
      : "Хост не ответил за 5 секунд. Проверьте установку и повторите подключение.";
    case "disconnected": return sharing
      ? "Соединение прервано. Проверьте в Malenia, сохранилась ли вкладка, затем повторите подключение."
      : "Хост завершил соединение. Проверьте установку и повторите подключение.";
    default: return "Не удалось проверить ответ Browser Bridge. Проверьте установку и повторите подключение.";
  }
}

function classifyNativeError(message) {
  if (/host not found|not registered/i.test(message)) return bridgeError("not_found");
  if (/forbidden|not allowed|access.*denied|blocked/i.test(message)) return bridgeError("forbidden");
  return bridgeError("disconnected");
}

const APP_BRIDGE_URL = "http://127.0.0.1:8765/v1/extension/message";
let transport = "native";

// Fallback when the browser cannot reach the native host (often an
// organisation policy): talk to the running Malenia app on loopback.
async function sendAppMessage(message) {
  if (typeof fetch !== "function") throw bridgeError("not_found");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESPONSE_TIMEOUT_MS);
  try {
    const response = await fetch(APP_BRIDGE_URL, {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify(message), signal: controller.signal, cache: "no-store"});
    if (!response.ok) throw bridgeError(response.status === 403 ? "forbidden" : "app_closed");
    const value = await response.json();
    if (!value || typeof value !== "object") throw bridgeError("protocol");
    return value;
  } catch (error) {
    throw error?.bridgeCode ? error : bridgeError("app_closed");
  } finally { clearTimeout(timer); }
}

async function sendNativeMessage(message) {
  if (transport === "app") return sendAppMessage(message);
  try { return await sendViaNative(message); }
  catch (error) {
    if (!["not_found", "forbidden", "disconnected"].includes(error.bridgeCode) || typeof fetch !== "function") throw error;
    try {
      const value = await sendAppMessage(message);
      transport = "app";
      return value;
    } catch (fallback) {
      throw fallback.bridgeCode === "app_closed" ? error : fallback;
    }
  }
}

function sendViaNative(message) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(bridgeError("timeout"));
    }, RESPONSE_TIMEOUT_MS);
    const finish = (error, response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(response);
    };
    try {
      chrome.runtime.sendNativeMessage(HOST_NAME, message, (response) => {
        // Always read lastError, including after timeout, to consume browser errors.
        const error = chrome.runtime.lastError;
        if (error) finish(classifyNativeError(error.message || ""));
        else if (!response || typeof response !== "object") finish(bridgeError("protocol"));
        else finish(null, response);
      });
    } catch {
      finish(bridgeError("disconnected"));
    }
  });
}

async function connect() {
  if (busy) return;
  busy = true;
  connected = false;
  updateButtons();
  setStatus("Проверяем соединение…");
  try {
    const response = await sendNativeMessage({ type: "hello" });
    if (!response.ok || response.host !== HOST_NAME) throw bridgeError("protocol");
    connected = true;
    sharedReadSupported = response.capabilities?.includes("read_shared_tab") === true;
    setStatus(transport === "app" ? "Маления подключена (через приложение). Можно передать вкладку." : "Маления подключена. Можно передать вкладку.", "ok");
  } catch (error) {
    setStatus(diagnostic(error), "error");
  } finally {
    busy = false;
    updateButtons();
  }
}

retryButton.addEventListener("click", () => void connect());
function sanitizedTab(tab) {
  if (typeof tab?.url !== "string") return null;
  let page;
  try { page = new URL(tab.url); } catch { return null; }
  if (!["http:", "https:"].includes(page.protocol) || page.username || page.password) return null;
  let suffix = "";
  // Preserve only the numeric worksheet identity, never arbitrary parameters.
  if (page.origin === "https://docs.google.com" &&
      /^\/spreadsheets\/d\/[A-Za-z0-9_-]+\/edit\/?$/.test(page.pathname)) {
    const gids = [...page.searchParams.getAll("gid"), ...new URLSearchParams(page.hash.slice(1)).getAll("gid")];
    if (gids.length && gids.every(gid => /^\d{1,16}$/.test(gid) && gid === gids[0])) suffix = "?gid=" + gids[0];
  }
  return {title: typeof tab.title === "string" ? tab.title.slice(0, 300) : "", url: page.origin + page.pathname + suffix};
}
shareAllButton.addEventListener("click", async () => {
  if (busy || !connected) return;
  busy = true;
  updateButtons();
  setStatus("Передаём список вкладок без содержимого страниц…");
  let sent = 0;
  let attempted = false;
  try {
    const tabs = await chrome.tabs.query({});
    const candidates = tabs.map(sanitizedTab).filter(Boolean).slice(0, 100);
    if (!candidates.length) { setStatus("Не нашлось обычных HTTP(S)-вкладок."); return; }
    for (const tab of candidates) {
      attempted = true;
      const response = await sendNativeMessage({type:"share_active_tab",request_id:crypto.randomUUID(),tab});
      if (!response?.ok) throw bridgeError("protocol");
      sent += 1;
    }
    setStatus(`Передано вкладок: ${sent}. Откройте «Браузер» в Malenia.`, "ok");
  } catch (error) {
    if (attempted) connected = false;
    setStatus(`Передано ${sent} вкладок. ${diagnostic(error, attempted)}`, "error");
  } finally {
    busy = false;
    updateButtons();
  }
});
shareButton.addEventListener("click", async () => {
  if (busy || !connected) return;
  busy = true;
  updateButtons();
  setStatus("Передаём только активную вкладку…");
  let sending = false;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || typeof tab.url !== "string") throw new Error("Не удалось получить адрес активной вкладки.");
    let page;
    try { page = new URL(tab.url); }
    catch { throw new Error("Не удалось проверить адрес вкладки."); }
    if (page.protocol !== "http:" && page.protocol !== "https:") {
      throw new Error("Можно передавать только обычные HTTP(S)-страницы.");
    }
    if (page.username || page.password) throw new Error("Нельзя передавать адреса со встроенными логином или паролем.");
    // Only this explicit single-tab gesture grants a temporary read.
    if (sharedReadSupported) await chrome.storage.session.remove(SHARED_READ_KEY);
    let selection = null;
    if (sharedReadSupported && page.protocol === "https:" && Number.isInteger(tab.id) && !tab.incognito) {
      try {
        const [frame] = await chrome.scripting.executeScript({target:{tabId:tab.id},
          func: expected => location.href === expected && !document.querySelector('input[type="password"]'),
          args:[tab.url]});
        if (frame?.result === true && frame.documentId) selection = {
          tabId:tab.id, documentId:frame.documentId, expected:tab.url,
          url:sanitizedTab(tab).url, expires:Date.now()+5*60*1000,
        };
      } catch { /* Metadata can still be shared if the browser disallows page access. */ }
    }
    sending = true;
    const response = await sendNativeMessage({
      type: "share_active_tab",
      request_id: crypto.randomUUID(),
      tab: sanitizedTab(tab)
    });
    if (!response.ok) throw bridgeError("protocol");
    if (selection) {
      await chrome.storage.session.set({[SHARED_READ_KEY]:selection});
      setStatus("Вкладка передана. В приватном чате напишите «Прочитай переданную вкладку». Доступ на 5 минут.", "ok");
    } else {
      setStatus(sharedReadSupported ? "Передан только адрес: эта вкладка недоступна для чтения." :
        "Вкладка передана в Malenia.", "ok");
    }
  } catch (error) {
    if (sending) {
      connected = false;
      setStatus(diagnostic(error, true), "error");
    } else {
      // Do not display a browser exception: it could include the unsanitized URL.
      const safe = ["Не удалось получить адрес активной вкладки.", "Не удалось проверить адрес вкладки.",
        "Можно передавать только обычные HTTP(S)-страницы.", "Нельзя передавать адреса со встроенными логином или паролем."];
      setStatus(safe.includes(error.message) ? error.message : "Не удалось прочитать текущую вкладку. Откройте расширение на обычной HTTP(S)-странице.", "error");
    }
  } finally {
    busy = false;
    updateButtons();
  }
});

void connect();

inspectButton.addEventListener("click", async () => {
  if (busy || !connected) return;
  busy = true;
  updateButtons();
  setStatus("Проверяем структуру активной вкладки…");
  try {
    const [tab] = await chrome.tabs.query({active:true,lastFocusedWindow:true});
    if (!tab || !Number.isInteger(tab.id) || typeof tab.url !== "string") throw new Error("tab");
    const page = new URL(tab.url);
    if (!["http:","https:"].includes(page.protocol) || page.username || page.password) throw new Error("url");
    const results = await chrome.scripting.executeScript({target:{tabId:tab.id},func:() => {
      const clean = value => String(value || "").replace(/\s+/g," ").trim().slice(0,120);
      const visible = el => !!(el && (el.getClientRects().length || el.getBoundingClientRect().width));
      const roots = [document], seen = new Set();
      const headers = [], labels = [];
      const structure = {inputs:0,unlabelled_inputs:0,frames:0,inaccessible_frames:0,shadow_roots:0};
      let hasGrid = false, virtualized = false, loginRequired = false;
      for (let i=0; i<roots.length && i<30; i++) {
        const root = roots[i];
        if (seen.has(root)) continue;
        seen.add(root);
        loginRequired ||= !!root.querySelector('input[type="password"]');
        hasGrid ||= !!root.querySelector('[role="grid"],[role="table"]');
        virtualized ||= !!root.querySelector('[aria-rowcount], [data-virtualized="true"], .ag-virtual-list-viewport');
        for (const el of root.querySelectorAll("table th, [role=columnheader]")) {
          if (visible(el)) headers.push(clean(el.innerText || el.getAttribute("aria-label")));
        }
        for (const el of root.querySelectorAll("input, textarea, [role=searchbox], [role=combobox]")) {
          const type = String(el.getAttribute("type") || "text").toLowerCase();
          if (["hidden","password","checkbox","radio","file","submit","button"].includes(type) || !visible(el)) continue;
          structure.inputs++;
          const widget=el.closest?.('[data-qa="chartkit-control"], .chartkit-control-item__control');
          const widgetCaption=widget?.querySelector('[data-qa="chartkit-control-title"], .chartkit-control-item__title-text');
          const fullCaption=widgetCaption?.querySelector('[title]');
          const label = clean(el.getAttribute("aria-label") || el.getAttribute("placeholder") ||
            (el.labels && Array.from(el.labels).map(x=>x.innerText || x.textContent).join(" ")) ||
            String(el.getAttribute("aria-labelledby") || "").split(/\s+/)
              .map(id=>root.getElementById?.(id)?.textContent || "").join(" ") ||
            fullCaption?.getAttribute('title') || widgetCaption?.getAttribute('title') || widgetCaption?.textContent);
          if (!label) structure.unlabelled_inputs++;
          labels.push(label || "[поле без подписи: " + type + "]");
        }
        for (const frame of root.querySelectorAll("iframe,frame")) {
          structure.frames++;
          try {
            if (frame.contentDocument) roots.push(frame.contentDocument);
            else structure.inaccessible_frames++;
          } catch { structure.inaccessible_frames++; }
        }
        // Open shadow roots are accessible without bypassing browser boundaries.
        for (const el of Array.from(root.querySelectorAll("*")).slice(0,10000)) {
          if (el.shadowRoot) { structure.shadow_roots++; roots.push(el.shadowRoot); }
        }
      }
      return {title:document.title.slice(0,300),
        table_headers:[...new Set(headers.filter(Boolean))].slice(0,40),
        search_labels:[...new Set(labels)].slice(0,30),structure,
        has_aria_grid:hasGrid,virtualized,login_required:loginRequired};
    }});
    const summary = results?.[0]?.result;
    if (!summary || typeof summary !== "object") throw new Error("snapshot");
    const response = await sendNativeMessage({type:"inspect_capabilities",request_id:crypto.randomUUID(),
      page:{url:page.origin+page.pathname,...summary}});
    if (!response?.ok || response.type!=="capabilities_inspected" || response.persisted!==false)
      throw bridgeError("protocol");
    const role = /inventa|инвент/i.test(page.hostname+" "+summary.title) ? "Инвентаризация" :
      /datalens|data.?lens/i.test(page.hostname+" "+summary.title) ? "DataLens" :
      /asgard|асгард/i.test(page.hostname+" "+summary.title) ? "Asgard" : "Неизвестный ресурс";
    auditStatus.textContent = role+": "+(summary.login_required?"похоже, требуется вход": "страница доступна")+
      "; заголовков: "+summary.table_headers.length+"; полей поиска: "+summary.search_labels.length+
      (summary.has_aria_grid?"; есть ARIA grid":"")+(summary.virtualized?"; вероятна виртуализация":"")+
      (summary.structure ? "; полей без подписи: "+summary.structure.unlabelled_inputs+
        "; фреймов: "+summary.structure.frames+" (недоступных: "+summary.structure.inaccessible_frames+")"+
        "; shadow roots: "+summary.structure.shadow_roots : "")+
      ". Заголовки: "+(summary.table_headers.join(" | ") || "не обнаружены")+
      ". Поля поиска: "+(summary.search_labels.join(" | ") || "не обнаружены")+
      ". Строки заказов не сохранялись.";
    auditStatus.className = "status ok";
    setStatus("Структурная диагностика завершена. Это ещё не проверка заказов.", "ok");
  } catch {
    auditStatus.textContent = "Не удалось проверить вкладку. Убедитесь, что активна обычная HTTP(S)-страница и расширению разрешён доступ.";
    auditStatus.className = "status error";
    setStatus("Проверка структуры не выполнена.", "error");
  } finally { busy=false; updateButtons(); }
});

