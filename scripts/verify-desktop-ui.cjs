// Exercise the built desktop UI in Chromium with a mocked native boundary.
// No corporate sites, OAuth credentials or real sheet writes are involved.
const assert=require("node:assert/strict");
const {spawn}=require("node:child_process");
const path=require("node:path");
const fs=require("node:fs");
const {chromium}=require("playwright");
const server=spawn(process.execPath,[path.resolve("desktop/node_modules/vite/bin/vite.js"),"preview","--host","127.0.0.1","--port","4173","--strictPort"],{cwd:path.resolve("desktop"),stdio:"pipe"});
const output=path.resolve(process.env.RUNNER_TEMP||".","malenia-ui");
fs.mkdirSync(output,{recursive:true});
(async()=>{
 let browser;
 try{
  for(let i=0;i<100;i++){try{if((await fetch("http://127.0.0.1:4173")).ok)break;}catch{} await new Promise(r=>setTimeout(r,100));}
  browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_EXECUTABLE?{executablePath:process.env.CHROMIUM_EXECUTABLE}:{})});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[];page.on("pageerror",e=>errors.push(String(e)));
  await page.addInitScript(()=>{
   const base="https://docs.google.com/spreadsheets/d/demo/edit";
   const restarted=sessionStorage.getItem("mock-restarted")==="yes";
   const state=window.__uiMock={running:restarted,authorized:restarted,extensionId:null,skills:Array.from({length:1000},(_,i)=>({id:"rule-"+i,title:"Правило "+i,terms:"",description:"",instructions:"Шаг "+i,status:"approved",builtin:false})),calls:[],job:null,kb:{folder:"",repo:"",branch:"",has_token:false,documents:0,sections:0,items:[],last_sync:null,status:{state:"idle",error:null}}};
   window.__TAURI_INTERNALS__={invoke:async(command,args)=>{
    state.calls.push({command,args});
    if(command==="start_agent"){state.running=true;return "Маления запущена";}
    if(command==="get_browser_audit_job")return state.job;
    if(command==="get_dashboard"){
     if(state.deferDashboard)await new Promise(resolve=>{state.releaseDashboard=resolve;});
     if(!state.running)throw "Агент не запущен";
     return {running:true,resources:{used_memory_percent:25,available_memory_bytes:8000000000,total_memory_bytes:16000000000,cpu_usage_percent:1,logical_processors:8,mode:"normal",recommended_parallel_jobs:1},tasks:[],events:[],permissions:[],browser_audit:null,browser_audit_job:state.job,browser_tabs:[
      {id:"sheet",url:base+"?gid=1",title:"ИНВента",shared_at:"2026-11-16"},
      {id:"dl",url:"https://datalens.yandex-team.ru/demo",title:"Заказы",shared_at:"2026-11-16"},
      {id:"as",url:"https://asgard.market.yandex-team.ru/orders",title:"Asgard",shared_at:"2026-11-16"},
      {id:"tracker",url:"https://st.yandex-team.ru/search",title:"Трекер",shared_at:"2026-11-16"}]};
    }
    if(command==="get_google_sheets_status")return {connected:state.authorized,status:state.authorized?"authorized":"not_connected",error:null};
    if(command==="connect_google_sheets"){state.authorized=true;return "Google подключён";}
    if(command==="analyze_active_inventa"&&sessionStorage.getItem("mock-year-test")==="yes"){
      const id=Number(new URL(args.spreadsheetUrl).searchParams.get("gid"));
      const day=id===1?"15":"16";
      const changed=sessionStorage.getItem("mock-year-changed")==="yes"&&id===1;
      if(args.inventoryYear!==undefined&&changed)throw "inventory_year_conflict";
      const year=changed?2027:args.inventoryYear;
      const title=day+".11 (Архив)";
      const date=year?year+"-11-"+day:null;
      return {source:{spreadsheet_id:"demo",sheet_id:id,gid_selected:true,sheet_title:title,
        available_sheets:[{id:1,title:"15.11 (Архив)"},{id:2,title:"16.11 (Архив)"}]},
        analysis:{sheet_inventory_date:changed?date:null,identification:{inventory_date:date,
          blocker:date?null:"unverified_date",ready:38,review:2,routes:{direct:37}}}};
    }
    if(command==="analyze_active_inventa")return {source:{spreadsheet_title:"ИНВента",sheet_title:args.spreadsheetUrl.endsWith("2")?"16.11.2026":"15.11.2026",available_sheets:[{id:1,title:"15.11.2026"},{id:2,title:"16.11.2026"}]},analysis:{identification:{inventory_date:args.spreadsheetUrl.endsWith("2")?"2026-11-16":"2026-11-15",ready:38,review:2,blocker:null,routes:{direct:37}},sheet_inventory_date:args.spreadsheetUrl.endsWith("2")?"2026-11-16":"2026-11-15",rows_analyzed:40,status_counts:{"Найден":20},duplicate_order_ids:[],invalid_date_rows:[],invalid_cost_rows:[],missing_ticket_rows:[],missing_required:{}}};
    if(command==="preview_inventory_lookup"){
      if(state.lookupFixture)return {preview:state.lookupFixture};
      if(state.deferLookup)await new Promise(resolve=>{state.releaseLookup=resolve;});
      if(state.unknownWrite&&args.writeProduct)return {preview:{outcome:"exact_match",source_row:2,tracker_checked:true,candidates_checked:1,sheet_write:"naming_write_unconfirmed"}};
    return {preview:{outcome:args.afterRow===0?"exact_match":"no_more_direct_orders",source_row:args.afterRow===0?2:null,tracker_checked:args.afterRow===0,candidates_checked:1,sheet_write:args.writeProduct&&args.afterRow===0?"name_saved":undefined,products:args.afterRow===0?[{title:"Тестовый товар (Вариант А)",ssku:"70001"}]:[],ticket_url:args.afterRow===0?"https://st.yandex-team.ru/ANOMALIISC-901":null}};
    }
    if(command==="check_inventa_order_batch"){state.job={job_id:"ui-job",status:"pending"};return {job:state.job,queued_orders:20,eligible_orders:20,batch_start:0,batch_end:20,remaining_orders:0};}
    if(command==="cancel_browser_audit"){state.job=null;return {};}
    if(command==="reset_inventa_order_batch")return {};
    if(command==="get_browser_bridge_setup")return {available:true,saved_extension_id:state.extensionId};
    if(command==="open_browser_extension_folder")return null;
    if(command==="register_browser_bridge"){state.extensionId=args.extensionId;return null;}
    if(command==="local_ai_engine")return {installed:false,running:false,status:""};
    if(command==="agent_api"){
     const p=args.path;state.conversations=state.conversations||{};
     if(p==="/v1/ai/providers")return {mode:"auto",learning:true,auto_web:true,local_model:null,order:["gemini","ollama"],providers:[{id:"gemini",name:"Google Gemini",kind:"cloud",hint:"",key_url:"",base_url:"",has_key:true,enabled:true,model:null}]};
     if(p==="/v1/assistant/conversations")return {conversations:Object.values(state.conversations).map(c=>({id:c.id,title:c.title,created_at:"2026-11-23",updated_at:"2026-11-23"}))};
     if(p.startsWith("/v1/assistant/conversations/")){const c=state.conversations[p.split("/").pop()];return {conversation:{...c,messages:[...c.messages]}};}
     if(p==="/v1/assistant/runs"){
      const body=args.body;const id=body.conversation_id||"00000000-0000-4000-8000-000000000001";
      const c=state.conversations[id]||(state.conversations[id]={id,title:body.message.slice(0,60),messages:[]});
      const n=c.messages.length;
      const user={id:"u"+n,conversation_id:id,role:"user",content:body.message,created_at:"",provider:null,model:null,feedback:0,meta:{}};
      const answer={id:"a"+n,conversation_id:id,role:"assistant",content:(body.instruction||"").includes("Сначала запроси номер обращения")?"Пришлите номер обращения.":"Вот план работы по вашей задаче.",created_at:"",provider:"gemini",model:"gemini-flash",feedback:0,meta:{}};
      c.messages.push(user,answer);
      state.run={conversation_id:id,user_message:user,message:answer,provider:"gemini",model:"gemini-flash"};return {run_id:"11111111-2222-4333-8444-555555555555"};
     }
     if(p.startsWith("/v1/assistant/runs/11111111-2222-4333-8444-555555555555")){const r=state.run;return {run_id:"x",next:3,done:true,error:null,result:r,events:[{type:"started",conversation_id:r.conversation_id,user_message:r.user_message},{type:"step",id:"s1",tool:"web_search",label:"Ищу в интернете",status:"done"},{type:"delta",text:r.message.content}]};}
     if(p.startsWith("/v1/ai/hardware"))return {hardware:{ram_gb:16,gpu:null,vram_gb:0,cpu_threads:8,os:"Windows",recommendation:{tier:"cpu-16",label:"16 ГБ",models:["qwen3.5:4b"],note:""}},installed:[],ollama_running:false,pull:{status:"idle",model:null,completed:0,total:0,error:null}};
     if(p==="/v1/assistant/memories")return {memories:[]};
     if(p==="/v1/assistant/projects"&&state.projectUnavailable)throw "offline";
     if(p==="/v1/assistant/projects"){state.projects=state.projects||[];if(args.method==="POST"){const pr={id:"aaaaaaaa-0000-4000-8000-00000000000"+(state.projects.length+1),name:args.body.name,instructions:args.body.instructions,kb_scope:args.body.kb_scope,created_at:"",updated_at:""};state.projects.push(pr);return {project:pr};}return {projects:state.projects};}
     if(p==="/v1/assistant/kb/sync")return {...state.kb,documents:34,sections:813,last_sync:"2026-11-24T10:00:00Z",items:[{path:"05-Операционные-инструкции/INVENTORY_PRODUCT_NAMING.md",title:"Наименования товаров",type:"operational-instruction",status:"active"}],status:{state:"done",error:null}};
     if(p==="/v1/assistant/kb"&&state.kbUnavailable)throw "offline";
     if(p==="/v1/assistant/kb"){if(args.method==="POST"){state.kb={...state.kb,...args.body,has_token:state.kb.has_token||!!args.body.token};delete state.kb.token;}return state.kb;}
     if(p==="/v1/ai/detect-key")return {provider:"gigachat"};
     if(p==="/v1/assistant/workspace")return {path:"C:\\Users\\demo\\Documents\\Маления"};
     if(p==="/v1/assistant/training")return {stats:{conversations:1,answers:2,liked:1,disliked:0,memories:0,lessons:0,skills:0,ready_for_finetune:false},personal_model:"sherlock-personal"};
     if(p==="/v1/server")return {enabled:false,running:false,port:8766,token:"mln-test",error:null,requests_served:0,addresses:[]};
     return {};
    }
    if(command==="get_skills")return {skills:state.skills};
    if(command==="skill_action"){
      if(args.action==="draft")state.skills.push({...args.payload,id:args.payload.request_id,status:"draft"});
      if(args.action==="approve")state.skills.find(x=>x.id===args.payload.id).status="approved";
      return {};
    }
    if(command==="get_knowledge")return {records:[]};
    // Non-workflow screens can ask for optional status data.
    return {available:true,models:["qwen3:8b"],items:[],entries:[],skills:[]};
   }};
  });
  await page.goto("http://127.0.0.1:4173");
  await page.getByRole("heading",{name:"Ассистент",exact:true}).waitFor();
  assert.equal(await page.getByLabel("Таблица и лист").count(),0);
  await page.screenshot({path:path.join(output,"01-first-launch.png"),fullPage:true});
  await page.getByRole("button",{name:"Запустить Малению",exact:true}).click();
  await page.locator(".connection-banner").waitFor({state:"detached"});
  const mainNav=page.getByRole("navigation",{name:"Основные разделы"});
  assert.deepEqual(await mainNav.getByRole("button").allTextContents(),["Чат","Инструменты","Память","Настройки"]);
  await page.getByRole("heading",{name:"Я Маления. Чем помочь?",exact:true}).waitFor();
  const hero=page.getByLabel("Быстрые действия");
  assert.equal(await hero.getByRole("button").count(),3);
  assert.equal(await page.getByRole("button",{name:"Приватно",exact:true}).isVisible(),true);
  assert.equal(await page.getByRole("button",{name:"Интернет",exact:true}).isVisible(),false);
  await page.locator("summary[aria-label='Параметры сообщения']").click();
  assert.equal(await page.getByRole("button",{name:"Интернет",exact:true}).isVisible(),true);
  await page.locator("summary[aria-label='Параметры сообщения']").click();
  const chooserPending=page.waitForEvent("filechooser");
  await hero.getByRole("button",{name:/Разобрать файл/}).click();
  const chooser=await chooserPending;
  assert.equal(chooser.isMultiple(),true);
  await hero.getByRole("button",{name:/Составить план/}).click();
  assert.match(await page.getByLabel("Сообщение",{exact:true}).inputValue(),/план рабочего дня/);
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(c=>c.args?.path==="/v1/assistant/runs").length),0);
  await hero.getByRole("button",{name:/Инвентаризация/}).click();
  await page.getByRole("heading",{name:"Инвентаризация",exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(c=>c.command==="check_inventa_order_batch").length),0);
  await mainNav.getByRole("button",{name:"Чат",exact:true}).click();
  assert.match(await page.getByLabel("Сообщение",{exact:true}).inputValue(),/план рабочего дня/);
  await page.getByLabel("Сообщение",{exact:true}).fill("");
  await page.setViewportSize({width:850,height:900});
  await page.locator(".toast").waitFor({state:"hidden"});
  await page.screenshot({path:path.join(output,"malenia-assistant-home.png"),fullPage:true});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await page.setViewportSize({width:1440,height:1000});

  const openSkills=async()=>{await mainNav.getByRole("button",{name:"Память",exact:true}).click();await page.getByRole("navigation",{name:"Знания и навыки"}).getByRole("button",{name:"Инструкции",exact:true}).click();};
  await page.getByLabel("Сообщение",{exact:true}).fill("Помоги составить план рабочего дня");
  await page.getByRole("button",{name:"Отправить",exact:true}).click();
  await page.getByText("Вот план работы по вашей задаче.",{exact:true}).waitFor();
  await page.getByLabel("Сообщение",{exact:true}).fill("Несохранённый черновик");
  const openInventory=async()=>{
    await mainNav.getByRole("button",{name:"Инструменты",exact:true}).click();
    await page.getByRole("button",{name:/^Инвентаризация Сверить/}).click();
  };
  await mainNav.getByRole("button",{name:"Инструменты",exact:true}).click();
  assert.equal(await page.locator(".tool-row").count(),1);
  await openSkills();
  await page.getByText("1–20 из 1000").waitFor();
  await page.getByRole("button",{name:"Далее",exact:true}).click();
  await page.getByText("21–40 из 1000").waitFor();
  await page.getByLabel("Поиск инструкций").fill("Шаг 997");
  await page.getByRole("button",{name:/Правило 997/}).click();
  await page.getByRole("dialog").getByText("Шаг 997").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button",{name:"Написать инструкцию"}).click();
  await page.getByLabel("Название",{exact:true}).fill("Аномалии");
  await page.getByLabel("Инструкция",{exact:true}).fill("Сначала запроси номер обращения.");
  await page.getByRole("button",{name:"Сохранить черновик"}).click();
  await page.getByText("Черновик сохранён. Проверьте его и утвердите.").waitFor();
  const saved=await page.evaluate(()=>window.__uiMock.calls.find(x=>x.command==="skill_action").args.payload);
  await page.getByRole("button",{name:"Утвердить",exact:true}).click();
  await page.getByRole("button",{name:"Применить в чате"}).click();
  await page.locator(".instruction-chip").getByText("Аномалии").waitFor();
  assert.equal(await page.getByLabel("Сообщение",{exact:true}).inputValue(),"Несохранённый черновик");
  await page.getByRole("button",{name:"Отправить",exact:true}).click();
  await page.getByText("Пришлите номер обращения.",{exact:true}).waitFor();
  assert.match(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="agent_api"&&x.args.path==="/v1/assistant/runs").at(-1).args.body.instruction),/Сначала запроси номер обращения/);
  await page.getByRole("button",{name:"Убрать",exact:true}).click();
  await page.getByLabel("Сообщение",{exact:true}).fill("Несохранённый черновик");
  assert.equal(saved.terms,"Аномалии");
  assert.equal(saved.instructions,"Сначала запроси номер обращения.");
  await mainNav.getByRole("button",{name:"Инструменты",exact:true}).click();
  await page.getByRole("heading",{name:"Инструменты",exact:true}).waitFor();
  assert.equal(await page.locator(".tool-feature").count(),1);
  await page.screenshot({path:path.join(output,"02-tools.png"),fullPage:true,animations:"disabled"});
  await mainNav.getByRole("button",{name:"Настройки",exact:true}).click();
  await page.getByRole("heading",{name:"Как Маления выбирает модель"}).waitFor();
  await page.screenshot({path:path.join(output,"02-models.png"),fullPage:true});
  const settingsNav=page.getByRole("navigation",{name:"Разделы настроек"});
  assert.equal(await settingsNav.getByRole("button",{name:"Модели ИИ",exact:true}).getAttribute("aria-current"),"page");
  await settingsNav.getByRole("button",{name:"Система",exact:true}).click();
  const diagnostic=page.getByRole("button",{name:"Диагностика расширения",exact:true});
  assert.equal(await diagnostic.isVisible(),false);
  await page.locator(".system-details summary").click();
  await diagnostic.waitFor();
  await page.screenshot({path:path.join(output,"workspace-system.png"),fullPage:true});

  await page.getByRole("navigation",{name:"Разделы настроек"}).getByRole("button",{name:"Сервер",exact:true}).click();
  await page.getByText("Сервер выключен").waitFor();
  assert.equal(await settingsNav.getByRole("button",{name:"Сервер",exact:true}).getAttribute("aria-current"),"page");

  await page.getByRole("navigation",{name:"Разделы настроек"}).getByRole("button",{name:"Подключения",exact:true}).click();
  await page.getByRole("button",{name:/Яндекс Браузер/}).click();
  await page.getByRole("button",{name:"Открыть папку расширения",exact:true}).click();
  await page.getByText(/Дополнительно: если расширение пишет/).click();
  await page.getByLabel(/^ID расширения/).fill("wrong-id");
  assert.equal(await page.getByRole("button",{name:"Настроить связь с браузером",exact:true}).isDisabled(),true);
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="register_browser_bridge").length),0);
  await page.getByLabel(/^ID расширения/).fill("a".repeat(32));
  await page.getByRole("button",{name:"Настроить связь с браузером",exact:true}).click();
  await page.getByText(/Регистрация завершена/).waitFor();
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="register_browser_bridge").length),1);
  await page.getByLabel(/^ID расширения/).fill("b".repeat(32));
  page.once("dialog",dialog=>dialog.dismiss());
  await page.getByRole("button",{name:"Настроить связь с браузером",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="register_browser_bridge").length),1);
  await page.getByLabel(/^ID расширения/).fill("a".repeat(32));
  await page.getByRole("button",{name:"Закрыть окно"}).click();
  await page.getByRole("button",{name:/^Google Sheets/}).click();
  await page.getByLabel("Google OAuth Desktop Client ID").fill("demo.apps.googleusercontent.com");
  await page.getByRole("button",{name:"Подключить Google",exact:true}).click();
  await page.getByRole("dialog").getByText("Подключён · чтение и редактирование",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  await page.screenshot({path:path.join(output,"02-connections.png"),fullPage:true});
  await openInventory();
  const select=page.getByLabel("Таблица и лист");
  await select.locator("option",{hasText:"16.11.2026"}).waitFor({state:"attached"});
  await select.selectOption({label:"16.11.2026"});
  await page.getByText("2026-11-16",{exact:true}).waitFor();
  const lookup=page.getByRole("region",{name:"Поиск и сверка товара"});
  await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).waitFor();
  for(const width of [1440,850]){
    await page.setViewportSize({width,height:1000});
    const heading=await lookup.locator("strong").first().boundingBox();
    const button=await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).boundingBox();
    const box=await lookup.boundingBox();
    assert.ok(heading&&button&&box&&button.y>heading.y+heading.height&&button.x+button.width<=box.x+box.width+1,
      "inventory lookup stays stacked inside its panel at width "+width);
  }
  await page.setViewportSize({width:1440,height:1000});
  assert.equal(await lookup.getByText("Источники поиска",{exact:true}).evaluate(el=>el.parentElement.open),false);
  await page.evaluate(()=>{window.__uiMock.deferLookup=true;});
  await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).click();
  await lookup.getByRole("progressbar",{name:"Сверка заказа выполняется"}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Начать проверку",exact:true}).isDisabled(),true);
  await page.evaluate(()=>{window.__uiMock.deferLookup=false;window.__uiMock.releaseLookup();});
  await lookup.getByText("Тестовый товар (Вариант А) · SSKU 70001").waitFor();
  await lookup.getByRole("link",{name:"Открыть найденный тикет"}).waitFor();
  await lookup.getByRole("button",{name:"Проверить следующий заказ"}).click();
  await lookup.getByText("Дальше нет готовых строк с прямыми номерами заказов.").waitFor();
  await lookup.getByRole("checkbox",{name:"Записывать результат в выбранный лист"}).check();
  await lookup.getByRole("button",{name:"Проверить и заполнить строку"}).click();
  await lookup.getByText("Полное название записано в «Наименование».").waitFor();
  const lookupCalls=await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="preview_inventory_lookup").map(x=>x.args));
  assert.deepEqual(lookupCalls.map(x=>[x.afterRow,x.writeProduct]),[[0,false],[2,false],[0,true]]);
  assert.ok(lookupCalls.every(x=>x.spreadsheetUrl.endsWith("gid=2")&&x.inventoryYear===2026&&
     x.searchUrl.endsWith("/orders")&&x.trackerUrl.endsWith("/search")));
  await page.evaluate(()=>{window.__uiMock.unknownWrite=true;});
  await lookup.getByRole("button",{name:"Повторить проверку",exact:true}).click();
  await lookup.getByRole("alert").getByText(/результат записи неизвестен/).waitFor();
  assert.equal(await lookup.getByRole("button",{name:"Повторить проверку",exact:true}).isDisabled(),true);
  assert.equal(await lookup.getByRole("button",{name:"Проверить следующий заказ",exact:true}).isDisabled(),true);
  await lookup.getByRole("checkbox",{name:"Записывать результат в выбранный лист"}).uncheck();
  assert.equal(await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).isEnabled(),true);
  await select.selectOption({label:"15.11.2026"});
  await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).waitFor();
  await select.selectOption({label:"16.11.2026"});
  await page.getByText("2026-11-16",{exact:true}).waitFor();
  await page.screenshot({path:path.join(output,"03-workspace.png"),fullPage:true});
  assert.equal(await page.getByRole("button",{name:"Начать проверку",exact:true}).count(),1);
  // Two modes: rules + Malenia (default) or rules only. This scenario checks the rules pass.
  assert.equal(await page.getByRole("radio",{name:/Правила \+ Маления/}).getAttribute("aria-checked"),"true");
  await page.getByRole("radio",{name:/Только правила/}).click();
  await page.getByRole("button",{name:"Начать проверку",exact:true}).click();
  await page.getByRole("button",{name:"Приостановить",exact:true}).waitFor();
  assert.equal(await select.isDisabled(),true);
  await page.getByRole("button",{name:"Приостановить",exact:true}).click();
  await page.getByText("Проверка на паузе",{exact:true}).first().waitFor();
  await mainNav.getByRole("button",{name:"Чат",exact:true}).click();
  const activeWork=page.getByLabel("Текущая работа",{exact:true});
  await activeWork.getByText("На паузе",{exact:true}).waitFor();
  await activeWork.getByRole("button",{name:"Открыть",exact:true}).click();
  await page.getByText("Проверка на паузе",{exact:true}).first().waitFor();

  const cancel=await page.evaluate(()=>window.__uiMock.calls.find(x=>x.command==="cancel_browser_audit"));
  assert.deepEqual(cancel.args,{jobId:"ui-job"});
  await mainNav.getByRole("button",{name:"Чат",exact:true}).click();
  await page.getByRole("heading",{name:"Ассистент",exact:true}).waitFor();
  await page.getByText("Вот план работы по вашей задаче.",{exact:true}).waitFor();
  assert.equal(await page.getByLabel("Сообщение",{exact:true}).inputValue(),"Несохранённый черновик");
  await page.screenshot({path:path.join(output,"04-assistant.png"),fullPage:true});
  await openInventory();
  assert.match(await select.inputValue(),/gid=2$/);
  assert.equal(await page.getByText(/Как работает проверка и дополнительные действия/).count(),0);
  page.once("dialog",dialog=>dialog.dismiss());
  await page.getByRole("button",{name:"Начать заново",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="reset_inventa_order_batch").length),0);
  await page.getByRole("radio",{name:/Правила \+ Маления/}).click();
  page.once("dialog",dialog=>dialog.accept());
  await page.getByRole("button",{name:"Начать заново",exact:true}).click();
  await page.getByRole("button",{name:"Приостановить",exact:true}).waitFor();
  const dashboardCount=()=>page.evaluate(()=>window.__uiMock.calls.filter(c=>c.command==="get_dashboard").length);
  const hiddenBaseline=await page.evaluate(()=>{
   Object.defineProperty(document,"hidden",{configurable:true,value:true});
   document.dispatchEvent(new Event("visibilitychange"));
   const count=command=>window.__uiMock.calls.filter(c=>c.command===command).length;
   window.__uiMock.job.status="completed";
   return {dashboard:count("get_dashboard"),job:count("get_browser_audit_job")};
  });
  const hiddenDashboardCount=hiddenBaseline.dashboard;
  await page.getByText("Проверка завершена",{exact:true}).waitFor();
  await page.waitForFunction(()=>window.__uiMock.calls.some(c=>c.command==="notify"&&c.args?.title==="Инвентаризация завершена"));
  // Keep the window hidden through two former dashboard intervals.
  await page.waitForTimeout(6200);
  assert.equal(await dashboardCount(),hiddenDashboardCount,"hidden window still loads the full dashboard");
  const jobPolls=await page.evaluate(()=>window.__uiMock.calls.filter(c=>c.command==="get_browser_audit_job").length);
  assert.equal(jobPolls,hiddenBaseline.job+1,"finished job is no longer polled");
  await page.evaluate(()=>{
   window.__uiMock.deferDashboard=true;
   delete document.hidden;
   document.dispatchEvent(new Event("visibilitychange"));
  });
  assert.equal(await dashboardCount(),hiddenDashboardCount+1,"dashboard refreshes immediately on return");
  await page.waitForTimeout(3200);
  assert.equal(await dashboardCount(),hiddenDashboardCount+1,"slow dashboard read does not overlap");
  await page.evaluate(()=>{
   window.__uiMock.deferDashboard=false;
   window.__uiMock.releaseDashboard();
  });
  await page.waitForFunction(count=>window.__uiMock.calls.filter(c=>c.command==="get_dashboard").length>count,hiddenDashboardCount+1);

  await page.getByRole("button",{name:"Разобрать спорные строки в чате"}).waitFor();
  assert.equal(await select.isVisible(),true);
  const queued=await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.command==="check_inventa_order_batch"));
  assert.equal(queued.length,2);
  assert.ok(queued.every(x=>x.args.spreadsheetUrl.endsWith("gid=2")));
  await page.screenshot({path:path.join(output,"inventa-modes.png"),fullPage:true});
  await page.getByText("Обсудить задачу в чате",{exact:true}).click();
  const priorRuns=await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.args?.path==="/v1/assistant/runs").length);
  await page.evaluate(()=>{window.__uiMock.kbUnavailable=true;});
  await page.getByRole("button",{name:/Статусы с Маленией/}).click();
  await page.getByText(/Не удалось проверить базу знаний/).waitFor();
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.args?.path==="/v1/assistant/runs").length),priorRuns);
  await page.evaluate(()=>{window.__uiMock.kbUnavailable=false;});
  // Without a knowledge base Malenia would guess: the app sends the user to connect it first.
  await page.getByRole("button",{name:/Статусы с Маленией/}).click();
  await page.getByText(/База знаний пока пуста/).waitFor();
  await page.evaluate(()=>{window.__uiMock.kb.documents=34;});
  await mainNav.getByRole("button",{name:"Инструменты",exact:true}).click();
  await openInventory();
  await page.getByText("Обсудить задачу в чате",{exact:true}).click();
  await page.evaluate(()=>{window.__uiMock.projectUnavailable=true;});
  await page.getByRole("button",{name:/Статусы с Маленией/}).click();
  await page.getByText(/Не удалось подтвердить проект/).waitFor();
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.args?.path==="/v1/assistant/runs").length),priorRuns);
  await page.evaluate(()=>{window.__uiMock.projectUnavailable=false;});
  // Hand the rest to Malenia: a new chat in the "Инвентаризация" project with the task.
  await page.getByRole("button",{name:/Статусы с Маленией/}).click();
  await page.getByLabel("Сообщение",{exact:true}).waitFor();
  for(let i=0;i<50&&!(await page.evaluate(()=>window.__uiMock.calls.some(x=>x.args?.path==="/v1/assistant/runs"&&/Разбери статусы/.test(x.args.body?.message||""))));i++)await page.waitForTimeout(100);
  const task=await page.evaluate(()=>window.__uiMock.calls.filter(x=>x.args?.path==="/v1/assistant/runs").at(-1).args.body);
  assert.match(task.message,/Разбери статусы/);
  assert.match(task.message,/gid=2/);
  assert.ok(task.project_id,"task goes to the Инвентаризация project");
  for(const width of [1440,1080,850]){
   await page.setViewportSize({width,height:900});
   await mainNav.getByRole("button",{name:"Память",exact:true}).click();
   await page.getByRole("navigation",{name:"Знания и навыки"}).getByRole("button",{name:"Своя модель",exact:true}).click();
   await page.getByText("Чему Маления уже научилась").waitFor();
   if(width===1440){
    await page.getByRole("navigation",{name:"Знания и навыки"}).getByRole("button",{name:"База знаний",exact:true}).click();
    await page.getByLabel("Репозиторий GitHub").fill("DoctorStrangeSH/Malenia_Knowledge_Base");
    await page.getByLabel("Токен GitHub").fill("github_pat_"+"x".repeat(30));
    await page.getByRole("button",{name:/Сохранить и синхронизировать/}).click();
    await page.getByText(/Готово: 34 документов, 813 разделов/).waitFor();
    await page.getByText("сохранён",{exact:true}).waitFor();
    await page.screenshot({path:path.join(output,"kb-1440.png"),fullPage:true});
    await page.getByRole("button",{name:"Новый проект"}).click();
    await page.getByPlaceholder("Например: Инвентаризация").fill("Отпуск");
    await page.getByRole("button",{name:"Сохранить",exact:true}).click();
    await page.getByRole("heading",{name:"Отпуск"}).waitFor();
    await page.screenshot({path:path.join(output,"project-1440.png"),fullPage:true});
    await page.getByRole("button",{name:"Все чаты",exact:true}).click();
   }
   for(const destination of ["Чат","Инструменты","Память","Настройки"]){
    await mainNav.getByRole("button",{name:destination,exact:true}).click();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth), destination+" horizontal overflow at "+width);
    await page.screenshot({path:path.join(output,destination+"-"+width+".png"),fullPage:true});
   }
   await openInventory();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth), "inventory overflow at "+width);
  }
  // Reload the actual frontend and let all component memory go away.
  await page.evaluate(()=>sessionStorage.setItem("mock-restarted","yes"));
  await page.reload();
  await openInventory();
  await select.locator("option",{hasText:"16.11.2026"}).waitFor({state:"attached"});
  await select.selectOption({label:"16.11.2026"});
  const previous=lookup.getByRole("checkbox",{name:"Записывать результат в выбранный лист"});
  await lookup.getByText("Сохранённая проверка",{exact:true}).waitFor();
  assert.equal(await previous.isChecked(),false);
  assert.equal(await previous.isDisabled(),true);
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.some(c=>c.command==="preview_inventory_lookup")),false);
  await lookup.getByRole("button",{name:"Продолжить сверку без записи"}).click();
  await lookup.getByText("Тестовый товар (Вариант А) · SSKU 70001").waitFor();
  assert.equal(await previous.isDisabled(),true,"read-only cannot clear a pending write");
  await lookup.getByRole("button",{name:"Я проверил ячейку",exact:true}).click();
  assert.equal(await previous.isEnabled(),true);
  assert.equal(await previous.isChecked(),false);
  const retry=await page.evaluate(()=>window.__uiMock.calls.find(c=>c.command==="preview_inventory_lookup").args);
  assert.deepEqual([retry.afterRow,retry.writeProduct],[0,false]);
  const savedFields=await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith("malenia:inventory-lookup:v1:")).map(key=>[key,JSON.parse(localStorage.getItem(key))]));
  assert.ok(savedFields.every(([key,value])=>/^[a-f0-9]{64}$/.test(key.split(":").at(-1))&&
      !["products","ticket_url","spreadsheetUrl","order"].some(field=>field in value)));
  // A blocked Tracker still shows that Asgard was verified, but cannot advance.
  const evidence=lookup.getByText("Сверка не подтверждена",{exact:true});
  await page.evaluate(()=>{window.__uiMock.lookupFixture={outcome:"access_required",source_row:2,
    tracker_checked:false,blocked_source:"tracker",products:[{title:"Тестовый товар",ssku:"14"}]};});
  await lookup.getByRole("button",{name:"Повторить проверку",exact:true}).click();
  await evidence.waitFor();
  await lookup.getByText("Состав заказа подтверждён",{exact:true}).waitFor();
  await lookup.getByText("Без записи",{exact:true}).waitFor();
  assert.equal(await lookup.getByRole("button",{name:"Проверить следующий заказ",exact:true}).count(),0);
  await lookup.getByText(/оставь строку непроверенной/).waitFor();
  await page.screenshot({path:path.join(output,"inventory-tracker-blocked.png"),fullPage:true});
  // An unknown new receipt must not be rendered as no changes or bypass review.
  await previous.check();
  await page.evaluate(()=>{window.__uiMock.lookupFixture={outcome:"exact_match",source_row:2,
    tracker_checked:true,candidates_checked:1,sheet_write:"new_unknown_receipt"};});
  await lookup.getByRole("button",{name:"Проверить и заполнить строку",exact:true}).click();
  await lookup.getByText("Запись не подтверждена",{exact:true}).waitFor();
  assert.equal(await lookup.getByText("Без изменений",{exact:true}).count(),0);
  assert.equal(await lookup.getByRole("button",{name:"Проверить следующий заказ",exact:true}).isDisabled(),true);
  await lookup.getByRole("button",{name:"Я проверил ячейку",exact:true}).click();
  await page.evaluate(()=>{delete window.__uiMock.lookupFixture;});
  // A different sheet has its own checkpoint.
  await select.selectOption({label:"15.11.2026"});
  await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).waitFor();
  assert.equal(await previous.isEnabled(),true);
  await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).click();
  await lookup.getByText("Тестовый товар (Вариант А) · SSKU 70001").waitFor();
  await page.reload();
  await openInventory();
  await lookup.getByText("Сохранённая проверка",{exact:true}).waitFor();
  await lookup.getByRole("button",{name:"Проверить следующий заказ",exact:true}).click();
  await lookup.getByText("Дальше нет готовых строк с прямыми номерами заказов.").waitFor();
  const next=await page.evaluate(()=>window.__uiMock.calls.find(c=>c.command==="preview_inventory_lookup").args);
  assert.deepEqual([next.afterRow,next.writeProduct],[2,false]);
  // Reload before an attempted write's response, not only after an uncertain response.
  await previous.check();
  await page.evaluate(()=>{window.__uiMock.deferLookup=true;});
  await lookup.getByRole("button",{name:"Проверить и заполнить строку",exact:true}).click();
  await lookup.getByRole("progressbar",{name:"Сверка заказа выполняется"}).waitFor();
  await page.reload();
  await openInventory();
  await lookup.getByText("Предыдущая проверка не подтвердила завершение.",{exact:false}).waitFor();
  assert.equal(await previous.isChecked(),false);
  assert.equal(await previous.isDisabled(),true);
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.some(c=>c.command==="preview_inventory_lookup")),false);
  await page.evaluate(()=>{
    sessionStorage.setItem("mock-year-test","yes");
    for(const key of Object.keys(localStorage))if(key.startsWith("malenia:inventory-lookup:"))localStorage.removeItem(key);
  });
  await page.reload();
  await openInventory();
  const year=page.getByLabel("Год листа",{exact:true});
  await year.waitFor();
  assert.equal(await page.getByRole("button",{name:"Начать проверку",exact:true}).isDisabled(),true);
  await year.fill("2026");
  await page.getByRole("button",{name:"Подтвердить год листа"}).click();
  await page.getByText("Год сохранён для этого листа.",{exact:true}).waitFor();
  await page.reload();
  await openInventory();
  await page.getByText(/Дата опознания: 2026-11-15/).waitFor();
  assert.equal(await year.count(),0);
  assert.equal(await page.evaluate(()=>window.__uiMock.calls.some(c=>c.command==="check_inventa_order_batch")),false);
  await lookup.getByRole("checkbox",{name:"Записывать результат в выбранный лист"}).uncheck();
  await lookup.getByRole("button",{name:"Проверить один заказ",exact:true}).click();
  await page.waitForFunction(()=>window.__uiMock.calls.some(c=>c.command==="preview_inventory_lookup"&&c.args.inventoryYear===2026&&!c.args.writeProduct));
  await lookup.getByText("Тестовый товар (Вариант А) · SSKU 70001").waitFor();
  await page.getByRole("button",{name:"Начать проверку",exact:true}).click();
  await page.waitForFunction(()=>window.__uiMock.calls.some(c=>c.command==="check_inventa_order_batch"&&c.args.inventoryDate==="2026-11-15"));
  await page.getByRole("button",{name:"Приостановить"}).click();
  await select.selectOption({label:"16.11 (Архив)"});
  await year.waitFor();
  assert.equal(await year.inputValue(),"");
  await select.selectOption({label:"15.11 (Архив)"});
  await page.getByText(/Дата опознания: 2026-11-15/).waitFor();
  await page.evaluate(()=>sessionStorage.setItem("mock-year-changed","yes"));
  await page.reload();
  await openInventory();
  await page.getByText(/Дата опознания: 2027-11-15/).waitFor();
  assert.equal(await page.getByRole("button",{name:"Забыть сохранённый год"}).count(),0);
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).some(k=>k.startsWith("malenia:inventory-year:"))),false);
  assert.deepEqual(errors,[]);
  console.log("Desktop UI: local browser setup and explicit replacement confirmation, assistant-first launch, persistent conversation and draft, tool search and categories, connections, inventory as a selected tool, exact sheet selection, pause/restart/completion and four destinations at three widths passed.");
 }finally{if(browser)await browser.close();server.kill();}
})().catch(error=>{console.error(error);process.exitCode=1;});
