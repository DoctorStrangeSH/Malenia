const assert=require("node:assert/strict");
const {JSDOM}=require("jsdom");
const fs=require("node:fs");
const vm=require("node:vm");
const code=fs.readFileSync("browser-extension/agent-browser.js","utf8");
const root="https://asgard.market.yandex-team.ru", order="00070000041";
const menu='<nav><button role="tab">Заказы</button><button role="tab">Логистические заказы</button><button role="tab">Обратный поток</button></nav>';
const logistic='<section><h2>Логистические заказы</h2><input placeholder="Заказ"></section>';
const ordinary='<input placeholder="Заказ"><input placeholder="Возврат"><input placeholder="Телефон" type="tel"><input placeholder="Email" type="email"><input placeholder="UID"><button aria-haspopup="menu">Дополнительно</button>';
async function fixture(kind){
 let dom,calls=[],close=0;
 let deferred=0, clock=0;
 const paint=page=>{
   const d=dom.window.document;
   d.body.innerHTML='<main><h1>Поиск</h1>'+menu+(page==="returns"?'<section><input placeholder="Внешний ID заказа"><input placeholder="Штрихкод коробки"><button>Найти</button></section>':
     '<section>'+(["sibling","ambiguous-sibling"].includes(kind)?'<div>'+ordinary+(kind==="ambiguous-sibling"?'<button>Найти</button>':"")+'</div>':ordinary)+(kind==="occupied"?'<input placeholder="Дополнительно" value="existing">':'')
     +(kind==="duplicate-field"?'<input placeholder="Заказ">':'')
     +(kind==="ambiguous-button"?'<button>Поиск</button><button>Найти</button>':
       ["enter","unhandled-enter","unsafe-sibling","manual-after-stop"].includes(kind)?'<button data-unsafe aria-label="Неизвестный значок"></button>':
       kind==="search-verb"?'<button data-search>Искать</button>':
       kind==="outline-magnifier"?'<button data-search><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10" cy="10" r="6"/><path d="M14.4 14.4L19 19"/></svg></button>':
       kind==="search-testid"?'<button data-search><svg data-testid="SearchIcon"></svg></button>':
       kind==="clear-icon"?'<button data-unsafe><svg><circle cx="10" cy="10" r="6"/><path d="M8 8L12 12"/><path d="M12 8L8 12"/></svg></button>':
       kind==="svg-title"?'<button data-search><svg><title>Найти заказы</title></svg></button>':
       ["sibling","ambiguous-sibling"].includes(kind)?'<div><button data-search title="Открыть панель поиска">Найти заказы</button></div>':
       ["delayed-enable","disabled"].includes(kind)?'<button aria-label="Поиск" disabled></button>':
       kind==="icon"?'<button><svg data-icon="search"></svg></button>':'<button aria-label="Поиск"></button>')
     +'</section>')+(kind==='parallel-section'?logistic:'')
     +(kind==="unsafe-sibling"?'<section><button data-unsafe>Найти</button></section>':'')+'</main>';
   if(kind==="composite")for(const input of d.querySelectorAll("input")) {
      const field=d.createElement("div");
      const caption=d.createElement("span");
      caption.textContent=input.placeholder+' :';
      input.before(field);field.append(caption,input);
   }
   d.querySelector("nav button").onclick=()=>{calls.push("orders");paint("orders");};
   for(const input of d.querySelectorAll("input"))input.addEventListener("input",()=>calls.push(input.dataset.fixtureCaption||input.placeholder));
   const field=d.querySelector('input[placeholder="Заказ"]');
   let committedOrder="";
   if(kind==="blur-commit")field.addEventListener("blur",()=>{committedOrder=field.value;});
   const find=()=>{
      if(kind==="blur-commit"&&committedOrder!==order){
        d.body.insertAdjacentHTML("beforeend",'<p role="alert">Заполните хотя бы одно поле для поиска.</p>');
        return;
      }
      assert.equal(d.querySelector('input[placeholder="Заказ"]')?.value || field.value,order);
      calls.push("search");
      if(kind==="required-field-after-search"){
        d.body.insertAdjacentHTML("beforeend",'<p role="alert">Заполните хотя бы одно поле для поиска.</p>');
        return;
      }
      d.body.innerHTML=kind==="denied-after"?'<div role="dialog">Доступ запрещён<form><input><button>Отправить</button></form></div>':
        '<main>RU Заказ '+order+'\nСостав заказа\nТестовый товар\nSSKU: 70001\nКомментарии по заказу\nСкрыто</main>';
      const submit=d.querySelector('form button');
      if(submit)submit.onclick=()=>calls.push("denied click");
   };
   const button=d.querySelector('button[aria-label="Поиск"],button:not([data-unsafe]):has(svg),button[data-search]');
   button?.addEventListener("click",find);
   for(const el of d.querySelectorAll("[data-unsafe]"))el.onclick=()=>calls.push("unsafe click");
   if(kind==="delayed-enable")field.addEventListener("input",()=>dom.window.setTimeout(()=>{button.disabled=false;},400));
   if(kind==="rerender")field.addEventListener("change",()=>{
     const replacement=field.cloneNode();
     replacement.value=field.value;
     field.replaceWith(replacement);
   });
   if(kind==="reset")field.addEventListener("change",()=>{field.value="";});
   if(kind==="manual-after-stop"){
     // The unidentified control is not clicked by the extension.
     const manual=d.createElement("button");
     manual.textContent="Действие";
     manual.onclick=find;
     field.after(manual);
   }
   if(kind==="composite")for(const field of d.querySelectorAll("input")){
     field.dataset.fixtureCaption=field.placeholder; field.removeAttribute("placeholder");
   }
   if(kind==="enter"){field.onkeydown=e=>{if(e.key==="Enter")find()};}
   if(kind==="denied-before")d.body.insertAdjacentHTML("beforeend",'<div role="dialog">Доступ запрещён<button>Отправить</button></div>');
 };
 const chrome={
  permissions:{async contains(){return kind!=="permission"}},
  tabs:{async create({url,active}){
    assert.equal(active,true);
    dom=new JSDOM("<body></body>",{url,runScripts:"outside-only"});
    Object.defineProperty(dom.window.HTMLElement.prototype,"innerText",{get(){return this.textContent}});
    dom.window.HTMLElement.prototype.getClientRects=function(){return [{}]};
    dom.window.SVGElement.prototype.getClientRects=function(){return [{}]};
    if(kind!=="late-hydration")paint(kind==="switch"?"returns":"orders");
    return {id:21};
   },
   async get(){return {id:21,status:"complete",url:dom.window.location.href}},
   async update(){throw Error("No guessed navigation")},async remove(){close++}},
  scripting:{async executeScript({func,args}){if(kind==="late-hydration"&&args[0]==="probe_orders"&&++deferred===3)paint("orders");dom.window.args=args;return [{result:await dom.window.eval("("+func.toString()+")(...args)")}]}}
 };
 const ctx={URL,chrome,module:{exports:{}},setTimeout:(fn)=>setTimeout(fn,1),Date:{now:()=>clock+=500}};
 vm.createContext(ctx);vm.runInContext(code,ctx);
 try{
  const result=await ctx.module.exports.perform({action:"lookup_direct_asgard",args:{order,search_url:kind==="plain-non-root"?root+"/search":root+"/"}});
  if(kind==="manual-after-stop"&&!close){
    // Click the precise control the fixture inserts, never an extension action.
    [...dom.window.document.querySelectorAll('button')].find(x=>x.textContent==="Действие")?.click();
  }
  return {result:JSON.parse(JSON.stringify(result)),calls,close};
 }finally{dom?.window.close()}
}
module.exports={fixture};
if(require.main===module)(async()=>{
 for(const kind of ["plain","plain-non-root","switch","icon","search-verb","outline-magnifier","search-testid","svg-title","sibling","delayed-enable","rerender","enter","denied-after","parallel-section","composite","late-hydration","blur-commit"]){
  const r=await fixture(kind);
  assert.deepEqual(r.calls,[...(kind==="switch"?["orders"]:[]),"Заказ","search"],kind);
  assert.equal(r.close,1);
  if(kind==="denied-after")assert.equal(r.result.error,"access_required");
  else {assert.match(r.result.text,/Тестовый товар/);assert.doesNotMatch(r.result.text,/Скрыто/);}
 }
 for(const [kind,error] of Object.entries({"occupied":"asgard_search_filters_present","duplicate-field":"asgard_order_field_ambiguous","ambiguous-button":"asgard_search_control_ambiguous","ambiguous-sibling":"asgard_search_control_ambiguous","denied-before":"access_required","permission":"site_not_allowed"})){
  const r=await fixture(kind);
  assert.deepEqual(r.calls,[],kind);
  assert.equal(r.result.error,error,kind);
 }
 const rejected=await fixture("required-field-after-search");
 assert.deepEqual(rejected.calls,["Заказ","search"]);
 assert.deepEqual(rejected.result,{error:"asgard_search_fields_required",asgard_tab_retained:true});
 assert.equal(rejected.close,0);
 for(const [kind,error] of Object.entries({"disabled":"asgard_search_control_disabled",
       "unhandled-enter":"asgard_search_control_unconfirmed", "unsafe-sibling":"asgard_search_control_unconfirmed",
       "manual-after-stop":"asgard_search_control_unconfirmed", "clear-icon":"asgard_search_control_unconfirmed", "reset":"asgard_search_state_changed"})){
  const r=await fixture(kind);
  assert.deepEqual(r.calls,kind==="manual-after-stop"?["Заказ","search"]:["Заказ"],kind);
  assert.equal(r.result.error,error,kind);
  assert.equal(r.result.asgard_tab_retained,true,kind);
  assert.equal(r.close,0,kind);
 }
 console.log("30 Asgard UI cases passed: exact Orders search, delayed control, safe diagnostics and no access-prompt interaction.");
})().catch(err=>{console.error(err);process.exitCode=1;});
