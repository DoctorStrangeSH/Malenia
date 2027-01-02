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
 try {
   for(let i=0;i<100;i++){
     try{if((await fetch("http://127.0.0.1:4173")).ok) break;}catch{}
     await new Promise(resolve=>setTimeout(resolve,100));
   }
   browser=await chromium.launch({headless:true,...(process.env.MALENIA_CHROMIUM ? {executablePath:process.env.MALENIA_CHROMIUM} : {})});
   const page=await browser.newPage({viewport:{width:1440,height:920}});
   const errors=[];
   page.setDefaultTimeout(7000);
   page.on("pageerror",error=>{console.error(error);errors.push(String(error));});
   await page.addInitScript(()=>{
     const models=["gpt-6.2-sol","gpt-6-luna","gpt-6.1-terra","gpt-6.3-astra","gpt-5.4-mini","gpt-5.4"]
       .map(id=>({id,input_price:1,output_price:5,efforts:["none","low","medium","high","xhigh","max"]
         .filter(e=>!(e==="none" && /sol|astra/.test(id)) && !(e==="max" && id.startsWith("gpt-5")))}));
     const status={connected:false,budget:100,spent:0,requests:0,input_tokens:0,output_tokens:0,models,available_models:null};
     const skills=Array.from({length:1000},(_,i)=>({id:"item-"+i,title:"Правило "+i,description:"",
       instructions:"Следуй инструкции "+i,terms:"",builtin:false,status:"approved"}));
     window.__TAURI_INTERNALS__={invoke:async(cmd,args={})=>{
       const {action,payload}=args;
       if(cmd==="get_ai_status") return {available:true,models:["qwen3:4b"]};
       if(cmd==="chat_ai") { window.lastLocal=args; return {model:args.model,message:{role:"assistant",content:"Локальный ответ"},context_tokens:args.contextTokens,reasoning_used:false}; }
       if(cmd==="get_skills")return {skills};
       if(cmd!=="openai_action")throw Error("unexpected command "+cmd);
       if(action==="save" || action==="check"){
         if(payload.model!=="auto")throw Error("Expected model discovery");
         status.connected=true;
         status.available_models=models.map(m=>m.id).filter(id=>id!==window.blocked);
       }
       if(action==="remove")status.connected=false;
       if(action==="budget")status.budget=payload.budget;
       if(action==="chat"){
         window.lastMessage=payload;
         if(window.failOnce){window.failOnce=false;throw "Нет связи с OpenAI";}
         status.spent+=.0012;
         const answer = payload.messages.length > 1 ?
           "Проверка разметки <img src=x onerror=alert(1)>" :
           "## План на неделю\n\n1. **Понедельник.** Встретьтесь с командой и выберите три цели.\n2. **Вторник и среда.** Соберите данные и подготовьте черновик.\n3. **Четверг.** На второй встрече обсудите правки.\n4. **Пятница.** Отправьте готовый отчёт и подведите итоги.";
         return {...status,answer,calculations:0,reason:"Анализ и расчёты",
           model:payload.model==="auto"?"gpt-6.2-sol":payload.model,
           effort:payload.effort==="auto"?"medium":payload.effort};
       }
       return {...status};
     }};
   });
   const byName=(name)=>page.getByRole("button",{name,exact:true});
   const click=async name=>byName(name).click();
   const capture=async name=>{
     await page.evaluate(()=>document.fonts.ready);
     assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
       document.querySelector(".composer").getBoundingClientRect().right<=innerWidth &&
       document.querySelector(".composer").getBoundingClientRect().bottom<=innerHeight), name+" overflow");
     await page.screenshot({path:path.join(output,name+".png"),animations:"disabled"});
   };
   await page.goto("http://127.0.0.1:4173");
   await byName("Подключить OpenAI").waitFor();
   assert.equal(await page.getByText("Инвентаризация",{exact:true}).count(),0);
   for(const [width,height] of [[1440,920],[850,640],[1080,760]]) {
     await page.setViewportSize({width,height});
     await capture("chat-"+width);
   }
   // Local Qwen works before a paid key is connected and uses the selected context.
   await click("Временный чат");
   await page.locator(".top .model-btn").click();
   await page.locator('.popup:popover-open [data-model="qwen3:4b"]').click();
   await byName("Qwen локально").waitFor();
   await page.setViewportSize({width:850,height:640});
   await capture("qwen-local");
   await page.locator(".top .context-btn").click();
   await page.locator('.popup:popover-open [data-context="32768"]').click();
   await page.locator("#message").fill("Длинный локальный запрос: "+"a".repeat(9500));
   await click("Отправить");
   await page.getByText("Локальный ответ",{exact:true}).waitFor();
   const local=await page.evaluate(()=>window.lastLocal);
   assert.equal(local.model,"qwen3:4b");
   assert.equal(local.contextTokens,32768);
   assert.ok(local.messages[0].content.length > 9500);
   assert.equal(local.useWeb,false);
   assert.equal(await page.evaluate(()=>window.lastMessage),undefined);
   assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("malenia:preferences")).contexts["qwen3:4b"]),32768);
   await page.locator(".top .model-btn").click();
   await page.locator('.popup:popover-open [data-model="auto"]').click();
   await click("Новый чат");
   await page.locator(".dialog .danger").click();
   await page.locator(".chat-title").waitFor({state:"detached"});
   await click("Подключить OpenAI");
   await capture("settings");
   await page.getByLabel("Ключ OpenAI API",{exact:true}).fill("only-a-test-value");
   await click("Проверить и сохранить");
   await byName("OpenAI").waitFor();
   assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("only-a-test-value")),false);
   await click("Настройки");
   await page.getByText("Доступно моделей — 6 из 6").waitFor();
   await page.evaluate(()=>window.blocked="gpt-6.1-terra");
   await click("Обновить список");
   await page.getByText("Доступно моделей — 5 из 6").waitFor();
   await click("Бюджет");
   await page.locator("input[type=number]").fill("80");
   await click("Сохранить");
   await page.getByText("из $80",{exact:true}).first().waitFor();
   await click("Закрыть");
   const chooseModel = async id => {
     await page.locator(".top .model-btn").click();
     await page.locator('.popup:popover-open [data-model="'+id+'"]').click();
   };
   const effortBtn = page.locator(".top .effort-btn");
   assert.equal(await page.locator(".top .model-btn").innerText(),"Авто");
   await page.setViewportSize({width:850,height:640});
   await page.locator(".top .model-btn").click();
   assert.equal(await page.locator(".model-option").count(),11);
   assert.ok(await page.locator('.popup:popover-open [data-model="gpt-6.1-terra"]').isDisabled());
   await capture("models");
   await page.locator('.popup:popover-open [data-model="gpt-6.2-sol"]').click();
   await effortBtn.click();
   assert.equal(await page.locator('.popup:popover-open [data-effort="none"]').count(),0);
   await page.locator('.popup:popover-open [data-effort="max"]').click();
   await chooseModel("gpt-5.4-mini");
   await effortBtn.click();
   assert.equal(await page.locator('.popup:popover-open [data-effort="max"]').count(),0);
   await page.locator('.popup:popover-open [data-effort="none"]').click();
   await chooseModel("gpt-6.2-sol");
   assert.match(await effortBtn.innerText(),/Максимальная/);
   await chooseModel("gpt-5.4");
   await effortBtn.click();
   await page.locator('.popup:popover-open [data-effort="high"]').click();
   await page.setViewportSize({width:1080,height:760});
   await click("Инструкции");
   assert.equal(await page.locator(".library .skill-row").count(),8);
   await page.getByPlaceholder("Поиск по названию или тексту").fill("Правило 999");
   await page.getByText("Правило 999",{exact:true}).click();
   await click("Применить в чате");
   await click("Составить план");
   const msg=page.locator("#message");
   assert.match(await msg.inputValue(),/Разбей задачу/);
   await msg.fill("План на неделю");
   await page.locator("input[type=file]").setInputFiles({name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("Две встречи")});
   await page.locator(".chip").getByText("notes.txt").waitFor();
   await click("Отправить");
   await page.locator(".markdown strong").first().waitFor();

   const payload=await page.evaluate(()=>window.lastMessage);
   assert.equal(payload.model,"gpt-5.4");
   assert.equal(payload.effort,"high");
   assert.match(await page.locator(".byline").innerText(),/GPT-5.4 · Высокая/);
   assert.equal(payload.instructions,"Следуй инструкции 999");
   assert.match(payload.messages[0].content,/Две встречи/);
   await page.locator("#toast").waitFor({state:"hidden"});
   await capture("conversation");
   await click("Тёмная тема");
   await capture("conversation-dark");
   await effortBtn.click();
   await capture("depth-dark");
   await page.keyboard.press("Escape");
   await page.evaluate(()=>window.failOnce=true);
   await msg.fill("Добавь сроки");
   await msg.press("Enter");
   await click("Повторить");
   await page.waitForFunction(()=>document.querySelectorAll(".answer").length===2);
   assert.equal(await page.locator(".markdown img").count(),0);
   assert.match(await page.locator(".markdown").last().innerText(),/onerror=alert/);
   await click("Временный чат");
   await chooseModel("auto");
   assert.match(await effortBtn.innerText(),/Авто/);
   await msg.fill("Временная заметка");
   await msg.press("Enter");
   await page.locator(".answer").waitFor();
   assert.equal(await page.evaluate(()=>window.lastMessage.model),"auto");
   assert.equal(await page.evaluate(()=>window.lastMessage.effort),"auto");
   assert.match(await page.locator(".byline").innerText(),/Авто · GPT-6.2 Sol · Средняя/);
   await chooseModel("gpt-5.4");
   await click("Новый чат");
   await page.locator(".dialog .danger").click();
   await page.reload();
   await page.locator(".chat-title").first().waitFor();
   assert.equal(await page.locator(".top .model-btn").innerText(),"GPT-5.4");
   assert.match(await effortBtn.innerText(),/Высокая/);
   assert.equal(await page.locator(".chat-title").count(),1);
   await page.locator(".chat-title").click();
   await page.getByText("Добавь сроки",{exact:true}).waitFor();
   await click("Действия с чатом");
   await click("Удалить");
   await page.locator(".dialog .danger").click();
   await page.locator(".chat-title").waitFor({state:"detached"});
   assert.deepEqual(errors,[]);
   console.log("Agent desktop passed: local Qwen 32K without API, 3 window sizes, connection, budget, 1000 instructions, file, 6 models, access, routing, reasoning, Markdown safety, history, retry, temporary chat, delete.");
 } finally { if(browser) await browser.close(); server.kill(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
