/* Malenia's own work tab: she opens, reads, types and clicks like a person,
 * but only on sites the user has granted to this extension, and never presses
 * buttons that change data. Commands come from the Malenia app on loopback. */
const MaleniaBrowser = (() => {
  const TAB_KEY = "maleniaAgentTab";
  const SHARED_READ_KEY = "maleniaSharedRead";

  async function readShared(args) {
    const selection = (await chrome.storage.session.get(SHARED_READ_KEY))?.[SHARED_READ_KEY];
    if (!selection || selection.expires <= Date.now()) return {error:"no_shared_tab"};
    if (args.url && args.url !== selection.url) return {error:"shared_tab_mismatch"};
    let tab;
    try { tab = await chrome.tabs.get(selection.tabId); } catch { return {error:"shared_tab_changed"}; }
    if (tab.incognito || tab.url !== selection.expected || !selection.expected.startsWith("https:"))
      return {error:"shared_tab_changed"};
    try {
      const [frame] = await chrome.scripting.executeScript({
        target:{tabId:selection.tabId, documentIds:[selection.documentId]},
        func: expected => {
          if (location.href !== expected) return {error:"shared_tab_changed"};
          if (document.querySelector('input[type="password"]')) return {error:"login_required"};
          const text = document.body?.innerText?.trim() || "";
          if (!text) return {error:"page_unreadable"};
          return {text:text.slice(0,6000), truncated:text.length>6000};
        },
        args:[selection.expected],
      });
      const current = (await chrome.storage.session.get(SHARED_READ_KEY))?.[SHARED_READ_KEY];
      if (!current || current.expires <= Date.now() || current.expires !== selection.expires ||
          current.tabId !== selection.tabId || current.documentId !== selection.documentId ||
          current.expected !== selection.expected) return {error:"shared_tab_changed"};
      if (frame?.documentId !== selection.documentId || !frame.result) return {error:"shared_tab_changed"};
      return frame.result.error ? {error:frame.result.error} : {...frame.result,url:selection.url};
    } catch { return {error:"shared_tab_changed"}; }
  }
  const RISKY = "удал|сохран|подтверд|измени|изменить|отмен|оформ|оплат|списа|заблок|закрыть|архив|переда|назнач|resolve|delete|remove|save|submit|confirm|cancel|apply|approve|применить|отправить";
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function originPattern(url) {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/*`;
  }

  async function allowed(url) {
    let parsed;
    try { parsed = new URL(url); } catch { return false; }
    if (parsed.protocol !== "https:") return false;
    try { return await chrome.permissions.contains({origins: [originPattern(url)]}); } catch { return false; }
  }

  async function workTab() {
    const stored = await chrome.storage.session.get(TAB_KEY);
    const id = stored?.[TAB_KEY];
    if (typeof id !== "number") return null;
    try { return await chrome.tabs.get(id); } catch { return null; }
  }

  async function waitLoad(tabId, timeout = 30000) {
    const end = Date.now() + timeout;
    await sleep(300);
    while (Date.now() < end) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") { await sleep(1200); return tab; }
      await sleep(250);
    }
    return chrome.tabs.get(tabId);
  }

  // ---- functions injected into the page -------------------------------
  // A narrow snapshot for a Tracker issue, not a dump of comments or controls.
  function trackerAnomalyInPage(expected = null) {
    if (expected !== null && location.href !== expected) return {error:"tracker_navigation_unconfirmed"};
    const url = new URL(location.href);
    const key = url.pathname.slice(1);
    if (url.protocol !== "https:" || !["st.yandex-team.ru","tracker.yandex-team.ru"].includes(url.hostname) ||
        !/^(ANOMALIISC|BRAKSC)-[0-9]+$/.test(key)) return {error:"unsupported_anomaly_page"};
    const clean = text => String(text || "").trim().replace(/\s+/g, " ");
    const visible = el => {
      const style = getComputedStyle(el);
      return el.getClientRects().length > 0 && style.visibility !== "hidden" &&
        !el.closest('[hidden],[aria-hidden="true"]');
    };
    const body = document.body?.innerText || "";
    if (document.querySelector('input[type="password"]')) return {error:"login_required"};
    if (/доступ запрещ[её]н|нет доступа к странице/i.test(body)) return {error:"access_required"};
    const description = body.split(/^[ \t]*(?:Комментарии(?:[ \t]+[0-9]+)?|Комбинированный поиск)[ \t]*$/im, 1)[0];
    const lines = description.split(/\r?\n/).map(clean).filter(Boolean);
    if (!lines.includes(key)) return {error:"tracker_issue_unconfirmed"};
    const field = name => {
      const values = lines.flatMap((line, i) => line.startsWith(name) ?
        [line.slice(name.length).trim() || lines[i + 1] || ""] : []);
      return values.length === 1 && values[0] && values[0].length <= 360 ? values[0] : "";
    };
    const site = field("Укажите СЦ, с которого вы обращаетесь:");
    const product = field("Наименование товара:");
    if (!site || !product) return {error:"tracker_issue_fields_missing"};

    function pairedWithHeading(table) {
      // Allow small wrapper layers, not unrelated tables farther down the page.
      for (let node = table, depth = 0; node && node !== document.body && depth < 4; node = node.parentElement, depth++) {
        let before = node.previousElementSibling;
        while (before && (!visible(before) || !clean(before.innerText))) before = before.previousElementSibling;
        if (before) return clean(before.innerText).toLowerCase() === "комбинированный поиск";
      }
      return false;
    }
    const ids = new Set();
    let recognized = 0;
    for (const table of document.querySelectorAll('table,[role="table"],[role="grid"]')) {
      if (!visible(table) || !pairedWithHeading(table)) continue;
      const rows = Array.from(table.querySelectorAll('tr,[role="row"]'));
      const declared = table.getAttribute("aria-rowcount");
      if (rows.length < 2 || rows.length > 100 || rows.some(row => !visible(row)) ||
          (declared !== null && Number(declared) !== rows.length)) return {error:"tracker_order_table_incomplete"};
      const cells = row => Array.from(row.children).filter(cell =>
        cell.matches('th,td,[role="columnheader"],[role="cell"],[role="gridcell"]'));
      const header = cells(rows[0]);
      const heading = header.map(cell => clean(cell.innerText).toLowerCase());
      const col = heading.indexOf("идентификатор заказа");
      if (col < 0) continue;
      if (heading.lastIndexOf("идентификатор заказа") !== col || !heading.includes("баркод"))
        return {error:"tracker_order_table_ambiguous"};
      const simple = cell => !["colspan","rowspan","aria-colspan","aria-rowspan"].some(key =>
        cell.hasAttribute(key) && cell.getAttribute(key) !== "1");
      if (!header.every(cell => visible(cell) && simple(cell) && cell.matches('th,[role="columnheader"]')))
        return {error:"tracker_order_table_ambiguous"};
      recognized++;
      for (const row of rows.slice(1)) {
        const rowCells = cells(row);
        if (rowCells.length !== header.length || !rowCells.every(cell => visible(cell) && simple(cell)))
          return {error:"tracker_order_table_incomplete"};
        const order = clean(rowCells[col].innerText);
        if (!/^[0-9]{8,20}$/.test(order)) return {error:"tracker_order_table_incomplete"};
        ids.add(order);
      }
    }
    if (recognized !== 1 || ids.size !== 1) return {error:"tracker_order_table_ambiguous"};
    const closed = lines.some(line => /^(Переоткрыть|(?:Статус: *)?Передан по маршруту)$/i.test(line));
    return {url:url.origin+url.pathname,text:[key,
      "Укажите СЦ, с которого вы обращаетесь:",site,"Наименование товара:",product,
      ...(closed ? ["Переоткрыть"] : [])].join("\n"),
      tracker_order_table:{version:1,order_ids:[...ids]}};
  }

  function snapshotInPage(focus) {
    const visible = el => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const clean = value => String(value || "").replace(/\s+/g, " ").trim();
    const labelOf = el => clean(el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText) ||
      el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") ||
      (el.closest("label") && el.closest("label").innerText) || "");
    document.querySelectorAll("[data-malenia-ref]").forEach(el => el.removeAttribute("data-malenia-ref"));
    const elements = [];
    let ref = 0;
    const selector = "a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=tab],[role=link],[role=menuitem],[role=option]";
    for (const el of document.querySelectorAll(selector)) {
      if (elements.length >= 150) break;
      if (!visible(el)) continue;
      ref += 1;
      el.setAttribute("data-malenia-ref", String(ref));
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role");
      const kind = tag === "a" || role === "link" ? "link" : ["input", "textarea", "select"].includes(tag) ? "field" : "button";
      const item = {ref, kind, label: (kind === "field" ? labelOf(el) : clean(el.innerText) || labelOf(el)).slice(0, 80)};
      if (kind === "field") item.value = clean(el.value).slice(0, 80);
      if (kind === "link" && el.href) item.href = String(el.href).slice(0, 200);
      elements.push(item);
    }
    let text = (document.body ? document.body.innerText : "").replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
    if (focus) {
      const words = focus.toLowerCase().split(/\s+/).filter(word => word.length > 1);
      const lines = text.split("\n");
      const keep = new Set();
      lines.forEach((line, index) => {
        const low = line.toLowerCase();
        if (words.some(word => low.includes(word))) for (let k = index - 3; k <= index + 8; k++) keep.add(k);
      });
      if (keep.size) text = [...keep].filter(i => i >= 0 && i < lines.length).sort((a, b) => a - b).map(i => lines[i]).join("\n");
    }
    const max = 9000;
    return {url: location.href, title: document.title, text: text.slice(0, max), truncated: text.length > max, elements};
  }

  function typeInPage(ref, value, submit) {
    const el = document.querySelector(`[data-malenia-ref="${ref}"]`);
    if (!el) return {error: "element_not_found"};
    const dialog = el.closest('[role="dialog"],.modal,dialog,form');
    if (el.matches('input[type="password"]') || dialog && /доступ запрещ[её]н/i.test(dialog.innerText || ""))
      return {error: "access_required"};
    el.focus();
    if (el instanceof HTMLSelectElement) {
      const option = [...el.options].find(o => o.text.trim() === value || o.value === value);
      if (!option) return {error: "option_not_found"};
      el.value = option.value;
    } else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, value); else el.value = value;
    }
    el.dispatchEvent(new Event("input", {bubbles: true}));
    el.dispatchEvent(new Event("change", {bubbles: true}));
    if (submit) {
      const options = {key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true};
      const handled = !el.dispatchEvent(new KeyboardEvent("keydown", options));
      el.dispatchEvent(new KeyboardEvent("keypress", options));
      el.dispatchEvent(new KeyboardEvent("keyup", options));
      if (!handled && el.form && typeof el.form.requestSubmit === "function") {
        try { el.form.requestSubmit(); } catch { /* the page handles Enter itself */ }
      }
    }
    return {ok: true};
  }

  function clickInPage(ref, risky) {
    const el = document.querySelector(`[data-malenia-ref="${ref}"]`);
    if (!el) return {error: "element_not_found"};
    const label = String(el.innerText || el.getAttribute("aria-label") || el.value || "").trim();
    const isLink = el.tagName === "A" || el.getAttribute("role") === "link" || el.getAttribute("role") === "tab";
    const dialog = el.closest("[role=dialog],.modal,dialog,form");
    if (dialog && /доступ запрещ[её]н/i.test(dialog.innerText || "")) return {error: "access_required"};
    if (!isLink && new RegExp(risky, "i").test(label)) return {error: "risky_button"};
    el.scrollIntoView({block: "center"});
    el.click();
    return {ok: true};
  }

  // ---- actions ---------------------------------------------------------
  async function read(tab, focus = "", anomaly = false) {
    if (/passport|login|auth|sso/i.test(new URL(tab.url).host + new URL(tab.url).pathname) && !await allowed(tab.url)) return {error: "login_required"};
    if (!await allowed(tab.url)) return {error: "site_not_allowed"};
    const url = new URL(tab.url);
    const trackerIssue = anomaly && ["st.yandex-team.ru","tracker.yandex-team.ru"].includes(url.hostname)
      && /^\/(ANOMALIISC|BRAKSC)-[0-9]+$/.test(url.pathname);
    const [frame] = await chrome.scripting.executeScript({target: {tabId: tab.id},
      func: trackerIssue ? trackerAnomalyInPage : snapshotInPage, args: trackerIssue ? [] : [focus]});
    return frame?.result || {error: "page_unreadable"};
  }

  // Only an ordinary, explicit GET search. This does not fill or submit forms.
  // Unknown SPA controls are not substituted by a guessed private endpoint.
  function directAsgardInPage(stage, order, expectedUrl) {
    if (location.origin !== "https://asgard.market.yandex-team.ru" || location.href !== expectedUrl ||
        !/^[0-9]{8,20}$/.test(order)) return {error:"asgard_navigation_unconfirmed"};
    const body = document.body?.innerText || "";
    if (/доступ запрещ[её]н|нет доступа к странице|укажите обоснование/i.test(body))
      return {error:"access_required"};
    if (document.querySelector('input[type="password"]')) return {error:"login_required"};
    const clean = text => String(text || "").trim().replace(/\s+/g," ");
    const visible = el => el.getClientRects().length > 0 && !el.closest('[hidden],[aria-hidden="true"]');
    if (stage === "search") {
      const fields = [...document.querySelectorAll("main form input, [role=main] form input")]
        .filter(el => visible(el) && !el.disabled && !el.readOnly && ["text","search","number"].includes(el.type)
          && /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(el.name)
          && /^(?:Заказ|Заказы|Номер заказа|ID заказа)$/i.test(clean(el.getAttribute("aria-label") ||
            el.labels?.[0]?.innerText || el.placeholder)));
      if (fields.length !== 1) return {error:"asgard_search_form_unconfirmed"};
      const {form, name, type} = fields[0];
      if (!form || form.method !== "get" || (type === "number" && order.startsWith("0")) ||
          form.closest('dialog,[role=dialog]') || [...form.elements].some(el=>el!==fields[0] && el.name && el.value))
        return {error:"asgard_search_form_unconfirmed"};
      const action = new URL(form.action,location.href);
      if (action.origin !== location.origin || action.pathname !== location.pathname || action.search || action.hash ||
          action.username || action.password) return {error:"asgard_search_form_unconfirmed"};
      action.searchParams.set(name,order);
      return {url:action.href};
    }
    if (stage === "result") {
      const validation = [...document.querySelectorAll('[role="alert"],[aria-live]')]
        .filter(visible).map(el=>el.innerText);
      if ([...validation,...body.split(/\r?\n/)].some(line=>
          /^Заполните хотя бы одно поле(?: для поиска)?[.!]?$/i.test(clean(line))))
        return {error:"asgard_search_fields_required"};
    }
    if (stage === "result" && !body.split(/\r?\n/).some(line=>
        /^(?:RU[ \t]+)?Заказ[ \t]+[0-9]{8,20}$/i.test(line.trim()))) {
      if (!body.split(/\r?\n/).some(line=>/^Заказы$/i.test(clean(line))))
        return {error:"asgard_results_unconfirmed"};
      const candidates = [];
      for (const table of document.querySelectorAll("main table, [role=main] table")) {
        if (!visible(table)) continue;
        const headers = [...table.querySelectorAll("thead th")].map(el=>clean(el.innerText));
        const indexes = headers.flatMap((h,i)=>/^(?:Заказ|Номер заказа|ID заказа)$/i.test(h)?[i]:[]);
        if (indexes.length !== 1) continue;
        for (const row of table.querySelectorAll("tbody tr")) {
          const cell = row.cells[indexes[0]];
          if (!cell || !visible(cell) || !visible(row) || clean(cell.innerText) !== order) continue;
          const links = [...cell.querySelectorAll("a[href]")].filter(visible);
          if (links.length!==1) return {error:"asgard_results_unconfirmed"};
          const target = new URL(links[0].href);
          if (target.origin!==location.origin || target.username || target.password || target.hash ||
              target.search || !/^\/(?:order|orders)\/[0-9]+\/?$/.test(target.pathname))
            return {error:"asgard_results_unconfirmed"};
          candidates.push(target.href);
        }
      }
      return candidates.length===1 ? {url:candidates[0]} : {error:"asgard_results_unconfirmed"};
    }
    if (!["card","result"].includes(stage)) return {error:"unknown_action"};
    const lines = body.split(/\r?\n/).map(line=>line.trim());
    const headings = lines.filter(line=>/^(?:RU\s+)?Заказ\s+[0-9]{8,20}$/i.test(line));
    const at = lines.indexOf("Состав заказа"), end = lines.indexOf("Комментарии по заказу");
    if (headings.length !== 1 || headings[0].split(/\s+/).at(-1) !== order ||
        at < 0 || end <= at || lines.lastIndexOf("Состав заказа")!==at)
      return {error:"asgard_order_unconfirmed"};
    const text = [headings[0],...lines.slice(at,end),"Комментарии по заказу"].join("\n");
    if (text.length > 6000) return {error:"asgard_order_unconfirmed"};
    return {url:location.href,text};
  }

  // Only the ordinary Orders search. No guessed endpoints, access prompts,
  // other search fields, general clicks or reuse of the user's existing tab.
  async function asgardSearchControls(stage, expectedUrl, order) {
    if (location.origin !== "https://asgard.market.yandex-team.ru" || location.href !== expectedUrl ||
        !/^[0-9]{8,20}$/.test(order)) return {error:"asgard_navigation_unconfirmed"};
    const clean = v => String(v || "").replace(/\s+/g," ").trim();
    const visible = el => el.getClientRects().length > 0 && !el.closest('[hidden],[aria-hidden="true"]');
    const blocked = () => {
      if (/доступ запрещ[её]н|нет доступа к странице|укажите обоснование/i.test(document.body?.innerText || ""))
        return {error:"access_required"};
      if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return {error:"login_required"};
      if ([...document.querySelectorAll('dialog[open],[role="dialog"],[aria-modal="true"]')].some(visible))
        return {error:"asgard_search_form_unconfirmed"};
      return null;
    };
    const refusal = blocked(); if (refusal) return refusal;
    const caption = el => visible(el) && !el.disabled &&
      !el.closest('footer,dialog,[role="dialog"]') && clean(el.innerText || el.textContent) === "Заказы";
    const inputs = () => [...document.querySelectorAll("input")].filter(el=>visible(el) &&
      !el.disabled && !el.readOnly && ["text","search","number","tel","email"].includes(el.type));
    const normalizeCaption=value=>clean(value).replace(/[\s:*＊]+$/g,"").toLowerCase();
    const searchable = inputs();
    const fieldLabels=el=>{
      const captions=[el.placeholder,el.getAttribute("aria-label"),
        ...[...(el.labels || [])].map(x=>x.innerText || x.textContent),
        ...(el.getAttribute("aria-labelledby") || "").split(/\s+/)
           .filter(Boolean).map(id=>document.getElementById(id)?.textContent)];
      for(let owner=el.parentElement,i=0;owner && i<6;owner=owner.parentElement,i++){
        if(searchable.filter(x=>owner.contains(x)).length!==1)break;
        for(const node of owner.querySelectorAll("label,span,div,p")){
          if(!visible(node)||node.contains(el)||node.closest('button,[role="button"],[role="tooltip"]'))continue;
          const linked=node.getAttribute("for");
          if(linked && linked!==el.id)continue;
          const caption=normalizeCaption(node.innerText || node.textContent);
          if(["заказ","номер заказа","id заказа","возврат","телефон","email","uid"].includes(caption))
            captions.push(caption);
        }
      }
      return captions.map(normalizeCaption).filter(Boolean);
    };
    const exact = () => inputs().filter(el => fieldLabels(el).some(name=>/^(Заказ|Номер заказа|ID заказа)$/i.test(name)));
    const expected=["Возврат","Телефон","Email","UID"];
    const findOrders = () => exact().flatMap(field=>{
      for(let region=field.parentElement;region && region!==document.body;region=region.parentElement){
        const members=inputs().filter(x=>region.contains(x));
        const neighbors=expected.map(name=>members.filter(el=>el!==field&&fieldLabels(el).includes(name.toLowerCase())));
        if(neighbors.every(matches=>matches.length===1)&&new Set(neighbors.map(matches=>matches[0])).size===expected.length){
          return [{field,region}];
        }
        // Never combine filters across independently rendered search panels.
        if(region.matches('form,section,fieldset,[role="tabpanel"],[role="main"],main'))break;
      }
      return [];
    });
    if (stage === "select_orders") {
      if (findOrders().length) return {error:"asgard_search_form_unconfirmed"};
      const tabs = [...document.querySelectorAll('[role=tab],a[href],button,[role=button]')].filter(el=>{
        if (!caption(el)) return false;
        for (let parent=el.parentElement,i=0;parent && i<5;parent=parent.parentElement,i++){
          const text=clean(parent.innerText || parent.textContent);
          if (text.length>1000) break;
          if (text.includes("Логистические заказы") && text.includes("Обратный поток")) return true;
        }
        return false;
      });
      const outer = tabs.filter(el=>!tabs.some(other=>other!==el&&other.contains(el)));
      if (outer.length !== 1) return {error:"asgard_search_form_unconfirmed"};
      const tab=outer[0], link=tab.closest("a[href]");
      if (link) {
        const to=new URL(link.href);
        if(to.origin!==location.origin||to.username||to.password||to.search||to.hash||link.target&&link.target!=="_self")
          return {error:"asgard_navigation_unconfirmed"};
        return {navigate:to.href};
      }
      if(tab.form && tab.type!=="button")return {error:"asgard_search_form_unconfirmed"};
      tab.click();
      return {switched:true};
    }
    const scoped=findOrders();
    if(scoped.length>1)return {error:"asgard_order_field_ambiguous"};
    if(!scoped.length)return {error:exact().length?"asgard_search_section_unconfirmed":"asgard_order_field_missing"};
    if(stage==="probe_orders")return {ready:true};
    let {field,region}=scoped[0];
    if(field.type==="number"&&order.startsWith("0"))return {error:"asgard_search_section_unconfirmed"};
    if(inputs().some(el=>region.contains(el)&&el.value))
      return {error:"asgard_search_filters_present"};
    const isSearchName = value => /^(Поиск|Искать|Найти|Найти заказ|Найти заказы|Поиск заказов|Найти по номеру заказа|Поиск по номеру заказа|Search|Search orders)$/i.test(clean(value));
    const boundary = 'form,section,fieldset,[role="tabpanel"],[role="main"],main';
    const isMagnifier = svg => {
      if(isSearchName(svg.getAttribute("aria-label")||svg.querySelector("title")?.textContent)||
         svg.matches('[data-icon="search"],[data-testid="SearchIcon"],[data-testid="search-icon"],.lucide-search')||
         [...svg.querySelectorAll('use')].some(use=>
           /#(?:icon-)?search$/i.test(use.getAttribute("href")||use.getAttribute("xlink:href")||"")))return true;
      // An unlabelled outline magnifier is one ring and one short, diagonal
      // handle at the ring edge. Arbitrary SVGs, clear, plus and lock are
      // not search controls. No screen coordinates or generic icon click.
      const marks=[...svg.querySelectorAll("circle,line,path,ellipse,rect,polyline,polygon,use")];
      if(marks.length!==2||marks.some(mark=>mark.closest('[transform]')))return false;
      const ring=marks.find(mark=>mark.localName==="circle"),handle=marks.find(mark=>mark!==ring);
      if(!ring||!handle)return false;
      const read=(el,name)=>{
        const value=el.getAttribute(name);
        return value!==null&&/^-?\d+(?:\.\d+)?$/.test(value)?Number(value):NaN;
      };
      const cx=read(ring,"cx"),cy=read(ring,"cy"),r=read(ring,"r");
      let points=handle.localName==="line"?["x1","y1","x2","y2"].map(name=>read(handle,name)):null;
      if(handle.localName==="path"){
        const m=(handle.getAttribute("d")||"").trim().match(/^M\s*(-?\d+(?:\.\d+)?)[ ,]+(-?\d+(?:\.\d+)?)\s*([lL])\s*(-?\d+(?:\.\d+)?)[ ,]+(-?\d+(?:\.\d+)?)$/);
        if(m){points=[Number(m[1]),Number(m[2]),Number(m[4]),Number(m[5])];
          if(m[3]==="l"){points[2]+=points[0];points[3]+=points[1];}
        }
      }
      if(!(r>0)||!points||![cx,cy,...points].every(Number.isFinite))return false;
      let [x1,y1,x2,y2]=points;
      const distance=(x,y)=>Math.hypot(x-cx,y-cy);
      if(distance(x1,y1)>distance(x2,y2))[x1,y1,x2,y2]=[x2,y2,x1,y1];
      const dx=x2-x1,dy=y2-y1,length=Math.hypot(dx,dy),near=distance(x1,y1),far=distance(x2,y2);
      return dx>0&&dy>0&&dx/dy>=0.6&&dx/dy<=1.67&&
        x1>cx&&y1>cy&&near>=0.75*r&&near<=1.25*r&&far>=1.35*r&&
        length>=0.3*r&&length<=1.55*r;
    };
    const findButtons = () => {
      const members=inputs().filter(x=>region.contains(x));
      let found=[];
      // Some layouts put the action next to (not inside) the filter grid.
      // Stay within the same panel and never include another group's fields.
      for(let scope=region,depth=0;scope && scope!==document.body && depth<4;scope=scope.parentElement,depth++){
        if(inputs().filter(x=>scope.contains(x)).length!==members.length)break;
        const buttons=[...scope.querySelectorAll('button,input[type="submit"],[role=button]')].filter(el=>{
          if(!visible(el)||el.closest('footer,dialog,[role=dialog],nav')||el.getAttribute("aria-haspopup"))return false;
          if(el.form && el.form!==field.form)return false;
          const owner=el.closest(boundary);
          if(owner&&!owner.contains(field))return false;
          const labelled=(el.getAttribute("aria-labelledby")||"").split(/\s+/).filter(Boolean)
            .map(id=>document.getElementById(id)?.textContent).join(" ");
          const accessibleName=clean(el.getAttribute("aria-label"))||clean(labelled);
          const text=clean(el.innerText||el.textContent)||(el.matches('input[type="submit"]')?clean(el.value):"");
          if(accessibleName)return isSearchName(accessibleName);
          if(text)return isSearchName(text);
          const title=clean(el.getAttribute("title"));
          if(title)return isSearchName(title);
          const icons=[...el.querySelectorAll('svg')].filter(svg=>!svg.closest('[hidden]')&&svg.getClientRects().length>0);
          return icons.length===1&&isMagnifier(icons[0]);
        });
        found=buttons;
        if(buttons.length>1||scope.matches(boundary))break;
      }
      return found;
    };
    if(findButtons().length>1)return {error:"asgard_search_control_ambiguous"};
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")?.set;
    if(!setter)return {error:"asgard_search_form_unconfirmed"};
    field.focus();
    setter.call(field,order);
    // Match ordinary text editing semantics for controlled order filters.
    field.dispatchEvent(new InputEvent("input", {
      bubbles:true, composed:true, inputType:"insertText", data:order
    }));
    field.dispatchEvent(new Event("change",{bubbles:true}));
    // An ordinary click on Search leaves the input first. A scripted click
    // does not move focus, so let blur-based forms commit before rechecking.
    field.blur();
    // Controlled forms can enable or render the control only after a debounce.
    // Re-check the same page and form before every candidate click.
    let candidate;
    for(let i=0;i<16;i++){
      await new Promise(resolve=>setTimeout(resolve,125));
      const after=blocked();if(after)return after;
      const current=findOrders();
      if(location.href!==expectedUrl||current.length!==1||current[0].field.value!==order||
         inputs().some(el=>el!==current[0].field&&current[0].region.contains(el)&&el.value))
        return {error:"asgard_search_state_changed"};
      // Frameworks can replace the input after the event. Re-identify it
      // by the verified Orders form and exact value without writing again.
      ({field,region}=current[0]);
      const matches=findButtons();
      if(matches.length>1)return {error:"asgard_search_control_ambiguous"};
      candidate=matches[0];
      if(candidate&&!candidate.matches(':disabled')&&!candidate.closest('[aria-disabled="true"],[inert]')){
        candidate.click();
        return {submitted:true,method:"button"};
      }
    }
    if(candidate)return {error:"asgard_search_control_disabled"};
    // A synthetic Enter may reach the verified field's handler, but it does
    // not cause native submission. Only accept it if matching results follow.
    const key={key:"Enter",code:"Enter",keyCode:13,which:13,bubbles:true,cancelable:true};
    field.dispatchEvent(new KeyboardEvent("keydown",key));
    return {submitted:true,method:"enter"};
  }

  async function lookupDirectAsgard(args) {
    const order = args.order;
    let url;
    try { url = new URL(args.search_url); } catch { return {error:"invalid_asgard_search_url"}; }
    if (typeof order !== "string" || !/^[0-9]{8,20}$/.test(order) ||
        url.origin !== "https://asgard.market.yandex-team.ru" || url.username || url.password || url.search || url.hash)
      return {error:"invalid_asgard_search_url"};
    if (!await allowed(url.href)) return {error:"site_not_allowed"};
    // Follow the status workflow: Asgard may hydrate its controls only in the selected tab.
    const tab = await chrome.tabs.create({url:url.href,active:true});
    let handoff=false;
    const handoffOnStop=async(result,formUrl)=>{
      if(!["asgard_search_state_changed","asgard_search_control_ambiguous","asgard_search_control_disabled",
           "asgard_search_control_unconfirmed","asgard_search_fields_required",
           "asgard_results_unconfirmed","asgard_order_unconfirmed"].includes(result?.error))
        return result;
      try {
        const tabState=await chrome.tabs.get(tab.id);
        const live=new URL(tabState.url);
        const orderCard=/^\/(?:order|orders)\/[0-9]+\/?$/.test(live.pathname);
        if(!tabState.incognito&&live.origin===url.origin&&!live.username&&!live.password&&!live.hash&&
           (live.href===formUrl || orderCard&&!live.search)&&await allowed(live.href)){
          handoff=true;
          return {...result,asgard_tab_retained:true};
        }
      } catch { /* The browser may already have closed this tab. */ }
      return result;
    };
    try {
      const stage = async (label, href) => {
        const loaded = await waitLoad(tab.id,8000);
        const live = new URL(loaded.url);
        const cardRedirect = label === "result" && loaded.url !== href && live.origin === url.origin &&
          !live.username && !live.password && !live.search && !live.hash &&
          /^\/(?:order|orders)\/[0-9]+\/?$/.test(live.pathname);
        if (loaded.url !== href && !cardRedirect) return {error:"asgard_navigation_unconfirmed"};
        if (!await allowed(loaded.url)) return {error:"site_not_allowed"};
        const [frame] = await chrome.scripting.executeScript({target:{tabId:tab.id},
          func:directAsgardInPage,args:[cardRedirect?"card":label,order,loaded.url]});
        return frame?.result || {error:"page_unreadable"};
      };
      const root = url.pathname === "/";
      let search = root ? {error:"asgard_search_form_unconfirmed"} : await stage("search",url.href);
      if (search.error === "asgard_search_form_unconfirmed") {
        const asgardOrigin = live => live.origin===url.origin && !live.username && !live.password;
        const controls = async (label, href) => {
          const current=await chrome.tabs.get(tab.id);
          if(current.url!==href||current.incognito||!await allowed(href))
            return {error:"asgard_navigation_unconfirmed"};
          const [frame] = await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},
            func:asgardSearchControls,args:[label,href,order]});
          return frame?.result || {error:"page_unreadable"};
        };
        const missing=["asgard_order_field_missing","asgard_search_section_unconfirmed"];
        const probeForm=async(href)=>{
          let probe;
          for(let i=0;i<4;i++){
            probe=await controls("probe_orders",href);
            if(!missing.includes(probe.error))return probe;
            if(i<3)await sleep(350);
          }
          return probe;
        };
        if(root)await waitLoad(tab.id,8000);
        const first=await probeForm(url.href);
        let actedFormUrl=url.href;
        let acted=first.ready ? await controls("submit",url.href) : first;
        if (missing.includes(acted.error)) {
          const switched=await controls("select_orders",url.href);
          if(switched.error)return switched.error==="asgard_search_form_unconfirmed"?acted:switched;
          if(switched.navigate){
            const destination=new URL(switched.navigate);
            if(!asgardOrigin(destination)||destination.search||destination.hash)
              return {error:"asgard_navigation_unconfirmed"};
            await chrome.tabs.update(tab.id,{url:destination.href});
          }
          const loaded=await waitLoad(tab.id,5000);
          const live=new URL(loaded.url);
          if(!asgardOrigin(live)||live.search||live.hash||!await allowed(live.href))
            return {error:"asgard_navigation_unconfirmed"};
          search=root?{error:"asgard_search_form_unconfirmed"}:await stage("search",live.href);
          if(!search.error){
            await chrome.tabs.update(tab.id,{url:search.url});
            const result=await stage("result",search.url);
            if(result.error||typeof result.text==="string")return await handoffOnStop(result,search.url);
            await chrome.tabs.update(tab.id,{url:result.url});
            return await stage("card",result.url);
          }
          if(search.error!=="asgard_search_form_unconfirmed")return search;
          const next=await probeForm(live.href);
          actedFormUrl=live.href;
          acted=next.ready?await controls("submit",live.href):next;
        }
        if(!acted.submitted){
          if(["asgard_search_state_changed","asgard_search_control_disabled"].includes(acted.error))
            return await handoffOnStop(acted,actedFormUrl);
          return acted;
        }
        const until=Date.now()+10000;
        do {
          await sleep(350);
          const loaded=await chrome.tabs.get(tab.id);
          const live=new URL(loaded.url);
          if(!asgardOrigin(live)||!await allowed(live.href))return {error:"asgard_navigation_unconfirmed"};
          if(loaded.status!=="complete")continue;
          const [frame]=await chrome.scripting.executeScript({target:{tabId:tab.id},
            func:directAsgardInPage,args:["result",order,live.href]});
          const result=frame?.result;
          if(result?.url && !result.text){
            const destination=new URL(result.url);
            if(!asgardOrigin(destination)||!await allowed(destination.href)||
               !/^\/(?:order|orders)\/[0-9]+\/?$/.test(destination.pathname)||destination.search||destination.hash)
              return {error:"asgard_navigation_unconfirmed"};
            await chrome.tabs.update(tab.id,{url:destination.href});
            const card=await stage("card",destination.href);
            return await handoffOnStop(card,actedFormUrl);
          }
          if(result?.error==="asgard_search_fields_required")return await handoffOnStop(result,actedFormUrl);
          if(result?.text||["access_required","login_required"].includes(result?.error))return result;
        }while(Date.now()<until);
        return await handoffOnStop({error:acted.method==="enter"?
          "asgard_search_control_unconfirmed":"asgard_results_unconfirmed"},actedFormUrl);
      }
      if (search.error) return search;
      await chrome.tabs.update(tab.id,{url:search.url});
      const result = await stage("result",search.url);
      if (result.error || typeof result.text === "string") return await handoffOnStop(result,search.url);
      await chrome.tabs.update(tab.id,{url:result.url});
      return await stage("card",result.url);
    } finally {
      if(!handoff){try { await chrome.tabs.remove(tab.id); } catch {}}
    }
  }

  // Ordinary Tracker GET search only. Never submits a form or presses a button.
  function trackerSearchInPage(stage, expectedUrl, order) {
    if (location.href !== expectedUrl || !/^[0-9]{8,20}$/.test(order))
      return {error:"tracker_navigation_unconfirmed"};
    const clean = value => String(value || "").trim().replace(/\s+/g," ");
    const visible = el => el.getClientRects().length > 0 && !el.closest('[hidden],[aria-hidden="true"]');
    if (document.querySelector('input[type="password"]')) return {error:"login_required"};
    const body = document.body?.innerText || "";
    if (/доступ запрещ[её]н|нет доступа к странице|укажите обоснование/i.test(body))
      return {error:"access_required"};
    if (stage === "search") {
      const fields = [...document.querySelectorAll('main form input,[role=main] form input')]
        .filter(el => visible(el) && !el.disabled && !el.readOnly && ["text","search"].includes(el.type) &&
          /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(el.name) &&
          /^(?:Поиск|Поиск задач|Поиск по задачам|Найти задачи|Поиск по тикетам|Search issues)$/i.test(
            clean(el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.placeholder)));
      if (fields.length !== 1) return {error:"tracker_search_form_unconfirmed"};
      const {form,name} = fields[0];
      if (!form || form.method !== "get" || form.closest('dialog,[role=dialog]') ||
          [...form.elements].some(el => el !== fields[0] && el.name && el.value))
        return {error:"tracker_search_form_unconfirmed"};
      const action = new URL(form.action,location.href);
      if (action.origin !== location.origin || !/^\/(issues|search)\/?$/.test(action.pathname) ||
          action.search || action.hash || action.username || action.password)
        return {error:"tracker_search_form_unconfirmed"};
      action.searchParams.set(name,order);
      return {url:action.href, field:name};
    }
    const inputQuery = new URL(expectedUrl).searchParams;
    if ([...inputQuery].length !== 1 || [...inputQuery][0][1] !== order)
      return {error:"tracker_results_unconfirmed"};
    const mains = [...document.querySelectorAll("main,[role=main]")].filter(visible);
    if (mains.length !== 1) return {error:"tracker_results_unconfirmed"};
    const main = mains[0], lines = (main.innerText || "").split(/\r?\n/).map(clean);
    const count = lines.filter(line => /^(?:Найдено|Всего)(?: задач)?\s*:\s*[0-9]{1,6}$/i.test(line));
    const echoed = lines.filter(line => /^(?:Запрос|Поиск по заказу)\s*:/i.test(line));
    if (lines.filter(line => /^Результаты поиска$/i.test(line)).length !== 1 ||
        count.length !== 1 || echoed.length !== 1 || echoed[0].split(":").at(-1).trim() !== order ||
        [...main.querySelectorAll('[aria-busy="true"],a[rel="next"],button,a')]
          .some(el => visible(el) && (el.getAttribute("aria-busy") === "true" || el.rel === "next" ||
            /^(?:ещ[её]|показать ещ[её]|загрузить ещ[её]|далее|следующая страница|next)$/i.test(
              clean(el.getAttribute("aria-label") || el.innerText)))))
      return {error:"tracker_results_unconfirmed"};
    const total = Number(count[0].split(":").at(-1));
    if (total > 50) return {error:"tracker_candidate_limit"};
    const seen = new Set();
    for (const link of main.querySelectorAll("a[href]")) {
      if (!visible(link)) continue;
      const key = clean(link.innerText);
      const target = new URL(link.href);
      if (!/^[A-Z][A-Z0-9]+-[0-9]+$/.test(key) || target.pathname !== "/" + key) continue;
      if (target.origin !== location.origin || target.username || target.password || target.search || target.hash)
        return {error:"tracker_results_unconfirmed"};
      seen.add(key);
    }
    if (seen.size !== total) return {error:"tracker_results_unconfirmed"};
    const keys = [...seen].filter(key => /^(?:ANOMALIISC|BRAKSC)-[0-9]+$/.test(key)).sort();
    return keys.length <= 5 ? {keys} : {error:"tracker_candidate_limit"};
  }

  async function lookupInventoryTracker(args) {
    const {order} = args;
    let url;
    try { url = new URL(args.search_url); } catch { return {error:"invalid_tracker_search_url"}; }
    if (typeof order !== "string" || !/^[0-9]{8,20}$/.test(order) ||
        !["https://st.yandex-team.ru","https://tracker.yandex-team.ru"].includes(url.origin) ||
        !/^\/(issues|search)\/?$/.test(url.pathname) || url.username || url.password || url.search || url.hash)
      return {error:"invalid_tracker_search_url"};
    if (!await allowed(url.href)) return {error:"site_not_allowed"};
    const tab = await chrome.tabs.create({url:url.href,active:false});
    try {
      const extract = async (href, func, args) => {
        const ready = await waitLoad(tab.id,7000);
        if (ready.status !== "complete" || ready.url !== href) return {error:"tracker_navigation_unconfirmed"};
        if (!await allowed(ready.url)) return {error:"site_not_allowed"};
        const [frame] = await chrome.scripting.executeScript({target:{tabId:tab.id},func,args});
        return frame?.result || {error:"tracker_cards_incomplete"};
      };
      const search = await extract(url.href,trackerSearchInPage,["search",url.href,order]);
      if (search.error) return search;
      const next = new URL(search.url);
      if (next.origin !== url.origin || !/^\/(issues|search)\/?$/.test(next.pathname) ||
          next.username || next.password || next.hash || [...next.searchParams].length !== 1 ||
          next.searchParams.get(search.field) !== order) return {error:"tracker_navigation_unconfirmed"};
      await chrome.tabs.update(tab.id,{url:next.href});
      const result = await extract(next.href,trackerSearchInPage,["results",next.href,order]);
      if (result.error) return result;
      const keys = result.keys;
      if (!Array.isArray(keys) || keys.length > 5 || new Set(keys).size !== keys.length ||
          !keys.every(key=>/^(?:ANOMALIISC|BRAKSC)-[0-9]+$/.test(key)))
        return {error:"tracker_results_unconfirmed"};
      const cards = [];
      for (const key of keys) {
        const href = url.origin + "/" + key;
        await chrome.tabs.update(tab.id,{url:href});
        const card = await extract(href,trackerAnomalyInPage,[href]);
        if (card.error || card.url !== href)
          return {error:["access_required","login_required","site_not_allowed"].includes(card.error)
            ? card.error : "tracker_cards_incomplete"};
        cards.push(card);
      }
      return {order,keys,cards};
    } finally { try { await chrome.tabs.remove(tab.id); } catch {} }
  }

  async function perform(command) {
    try {
      const args = command.args || {};
      if (command.action === "read_shared") return await readShared(args);
      if (command.action === "lookup_direct_asgard") return await lookupDirectAsgard(args);
      if (command.action === "lookup_inventory_tracker") return await lookupInventoryTracker(args);
      if (!["open","read","back","type","click"].includes(command.action)) return {error:"unknown_action"};
      if (command.action === "open") {
        const url = String(args.url || "");
        if (!await allowed(url)) return {error: "site_not_allowed"};
        let tab = await workTab();
        if (tab) await chrome.tabs.update(tab.id, {url});
        else tab = await chrome.tabs.create({url, active: false});
        await chrome.storage.session.set({[TAB_KEY]: tab.id});
        return read(await waitLoad(tab.id), "", args.anomaly === true);
      }
      const tab = await workTab();
      if (!tab) return {error: "no_work_tab"};
      if (command.action === "read") return read(tab, String(args.focus || ""));
      if (command.action === "back") {
        await chrome.tabs.goBack(tab.id);
        return read(await waitLoad(tab.id));
      }
      if (!await allowed(tab.url)) return {error: "site_not_allowed"};
      const [frame] = await chrome.scripting.executeScript({
        target: {tabId: tab.id},
        func: command.action === "type" ? typeInPage : clickInPage,
        args: command.action === "type" ? [Number(args.ref), String(args.text || ""), args.submit !== false] : [Number(args.ref), RISKY],
      });
      if (frame?.result?.error) return frame.result;
      await sleep(1500);
      return read(await waitLoad(tab.id, 20000));
    } catch (error) {
      return {error: /No tab|closed/i.test(String(error?.message)) ? "no_work_tab" : "browser_error"};
    }
  }

  // ---- long polling the app ------------------------------------------------
  let looping = false;
  async function post(message, timeout) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const id = crypto.randomUUID();
      const response = await fetch("http://127.0.0.1:8765/v1/extension/message", {
        method: "POST", headers: {"Content-Type": "application/json"}, cache: "no-store",
        body: JSON.stringify({...message, request_id: id}), signal: controller.signal});
      if (!response.ok) throw new Error("app_unavailable");
      const value = await response.json();
      if (!value || value.request_id !== id) throw new Error("host_protocol");
      return value;
    } finally { clearTimeout(timer); }
  }

  async function loop() {
    if (looping) return;
    looping = true;
    let failures = 0;
    try {
      while (failures < 3) {
        try { await chrome.runtime.getPlatformInfo(); } catch { /* keeps the worker alive */ }
        let command = null;
        try {
          const claimed = await post({type: "claim_browser_command", wait: 20, shared_read: true}, 30000);
          if (!claimed?.ok) throw new Error("claim_failed");
          command = claimed.command;
          failures = 0;
        } catch {
          failures += 1;
          await sleep(3000);
          continue;
        }
        if (!command) continue;
        const result = await perform(command);
        try { await post({type: "finish_browser_command", id: command.id, result}, 20000); } catch { /* app restarted */ }
      }
    } finally { looping = false; }
  }

  return {perform, loop, trackerAnomalyInPage, snapshotInPage, typeInPage, clickInPage, RISKY};
})();
if (typeof module !== "undefined") module.exports = MaleniaBrowser;
