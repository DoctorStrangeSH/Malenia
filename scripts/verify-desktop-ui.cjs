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
   browser=await chromium.launch({headless:true});
   const page=await browser.newPage({viewport:{width:1440,height:920}});
   const errors=[];
   page.setDefaultTimeout(7000);
   page.on("pageerror",error=>{console.error(error);errors.push(String(error));});
   await page.addInitScript(()=>{
     const status={connected:false,budget:100,spent:0,requests:0,input_tokens:0,output_tokens:0};
     const skills=Array.from({length:1000},(_,i)=>({id:"item-"+i,title:"Правило "+i,description:"",
       instructions:"Следуй инструкции "+i,terms:"",builtin:false,status:"approved"}));
     window.__TAURI_INTERNALS__={invoke:async(cmd,{action,payload}={})=>{
       if(cmd==="get_skills")return {skills};
       if(cmd!=="openai_action")throw Error("unexpected command "+cmd);
       if(action==="save")status.connected=true;
       if(action==="remove")status.connected=false;
       if(action==="budget")status.budget=payload.budget;
       if(action==="chat"){
         window.lastMessage=payload;
         if(window.failOnce){window.failOnce=false;throw "Нет связи с OpenAI";}
         status.spent+=.0012;
         const answer = payload.messages.length > 1 ?
           "Проверка разметки <img src=x onerror=alert(1)>" :
           "## План на неделю\n\n1. **Понедельник.** Встретьтесь с командой и выберите три цели.\n2. **Вторник и среда.** Соберите данные и подготовьте черновик.\n3. **Четверг.** На второй встрече обсудите правки.\n4. **Пятница.** Отправьте готовый отчёт и подведите итоги.";
         return {...status,answer,calculations:0};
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
   await click("Подключить OpenAI");
   await capture("settings");
   await page.locator("dialog .model-btn").click();
   await page.locator("dialog .model-option").first().click();
   await page.getByLabel("Ключ OpenAI API",{exact:true}).fill("only-a-test-value");
   await click("Проверить и сохранить");
   await byName("OpenAI").waitFor();
   assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("only-a-test-value")),false);
   await click("Настройки");
   await click("Бюджет");
   await page.locator("input[type=number]").fill("80");
   await click("Сохранить");
   await page.getByText("из $80",{exact:true}).first().waitFor();
   await click("Закрыть");
   await click("GPT-5.4 mini");
   await page.locator(".model-option").last().click();
   await byName("GPT-5.4").waitFor();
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
   assert.equal(payload.instructions,"Следуй инструкции 999");
   assert.match(payload.messages[0].content,/Две встречи/);
   await page.locator("#toast").waitFor({state:"hidden"});
   await capture("conversation");
   await click("Тёмная тема");
   await capture("conversation-dark");
   await page.evaluate(()=>window.failOnce=true);
   await msg.fill("Добавь сроки");
   await msg.press("Enter");
   await click("Повторить");
   await page.waitForFunction(()=>document.querySelectorAll(".answer").length===2);
   assert.equal(await page.locator(".markdown img").count(),0);
   assert.match(await page.locator(".markdown").last().innerText(),/onerror=alert/);
   await click("Временный чат");
   await msg.fill("Временная заметка");
   await msg.press("Enter");
   await page.locator(".answer").waitFor();
   await click("Новый чат");
   await page.locator(".dialog .danger").click();
   await page.reload();
   await page.locator(".chat-title").first().waitFor();
   assert.equal(await page.locator(".chat-title").count(),1);
   await page.locator(".chat-title").click();
   await page.getByText("Добавь сроки",{exact:true}).waitFor();
   await click("Действия с чатом");
   await click("Удалить");
   await page.locator(".dialog .danger").click();
   await page.locator(".chat-title").waitFor({state:"detached"});
   assert.deepEqual(errors,[]);
   console.log("Agent desktop passed: 3 window sizes, connection, budget, 1000 instructions, file, model, Markdown safety, history, retry, temporary chat, delete.");
 } finally { if(browser) await browser.close(); server.kill(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
