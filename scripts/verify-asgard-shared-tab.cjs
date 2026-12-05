const assert=require("node:assert/strict");
const {JSDOM}=require("jsdom");
const fs=require("node:fs");
const vm=require("node:vm");
const code=fs.readFileSync("browser-extension/agent-browser.js","utf8");
const root="https://asgard.market.yandex-team.ru/", order="00070000041";
async function fixture(kind){
 const calls=[];
 const dom=new JSDOM('<main><h1>Поиск</h1><section><input placeholder="Заказ" title="Поисковое поле"><input placeholder="Возврат"><input placeholder="Телефон"><input placeholder="Email"><input placeholder="UID"><button aria-label="Поиск"></button></section></main>',{url:root,runScripts:"outside-only"});
 const tabId=14;
 const selected={id:tabId,url:root,documentId:"exact-doc",expires:Date.now()+10000};
 if(kind==="expired")selected.expires=Date.now()-1;
 const {document,HTMLElement}=dom.window;
 Object.defineProperty(HTMLElement.prototype,"innerText",{get(){return this.textContent}});
 HTMLElement.prototype.getClientRects=function(){return [{}]};
 if(kind==="other-filter")document.querySelector('[placeholder="Возврат"]').value="not_empty";
 if(kind==="missing-field")document.querySelector('[placeholder="Заказ"]').placeholder="Другое поле";
 if(kind==="wrong-section")document.querySelector('[placeholder="UID"]').placeholder="Незнакомый фильтр";
 document.querySelectorAll("input").forEach(i=>i.addEventListener("input",()=>calls.push(["fill",i.placeholder,i.value])));
 document.querySelector('button').onclick=()=>{
   calls.push(["search"]);
   document.body.innerHTML=kind==="denied"?
     '<div role="dialog">Доступ запрещён<input><button>Отправить</button></div>':
     '<main>RU Заказ '+order+'\nСостав заказа\nТестовый товар\nSSKU: 70001\nКомментарии по заказу\nСкрыто</main>';
   if(kind==="denied")document.querySelector('button').onclick=()=>calls.push(["gate"]);
 };
 const chrome={
  permissions:{async contains(){return kind!=="permission"}},
  storage:{session:{async get(key){return kind==="no-binding"?{}:{[key]:selected}}}},
  tabs:{async get(id){assert.equal(id,tabId);return {id,status:"complete",url:kind==="navigated"?root+"elsewhere":root}},
        async create(){assert.fail("must not reopen the root URL")},async remove(){assert.fail("must not close the user's tab")}},
  scripting:{async executeScript({target,func,args}){
    assert.equal(target.tabId,tabId);
    if(args[0]==="submit_shared"){
      assert.deepEqual([...target.documentIds],["exact-doc"]);
      if(kind==="document-changed")throw Error("No document");
    }
    dom.window.args=args;
    return [{documentId:"exact-doc",result:await dom.window.eval("("+func.toString()+")(...args)")}];
  }}
 };
 const ctx={URL,chrome,module:{exports:{}},setTimeout:(fn)=>setTimeout(fn,1),Date};
 vm.createContext(ctx);vm.runInContext(code,ctx);
 try{
  return {result:await ctx.module.exports.perform({action:"lookup_direct_asgard",args:{order,search_url:root}}),calls};
 }finally{dom.window.close()}
}
(async()=>{
 for(const kind of ["plain","denied"]){
  const r=await fixture(kind);
  assert.deepEqual(r.calls,[["fill","Заказ",order],["search"]]);
  if(kind==="denied")assert.equal(r.result.error,"access_required");
  else {assert.match(r.result.text,/Тестовый товар/);assert.doesNotMatch(r.result.text,/Скрыто/);}
 }
 for(const [kind,error] of [["no-binding","asgard_shared_tab_required"],["expired","asgard_shared_tab_required"],
   ["navigated","asgard_shared_tab_changed"],["document-changed","asgard_shared_tab_changed"],
   ["permission","site_not_allowed"],["other-filter","asgard_search_filters_present"],
   ["missing-field","asgard_order_field_unconfirmed"],["wrong-section","asgard_search_section_unconfirmed"]]){
  const r=await fixture(kind);assert.equal(r.result.error,error,kind);assert.deepEqual(r.calls,[],kind);
 }
 console.log("10 shared Asgard tab scenarios passed: exact document, expired grant, changed page, safe filters and access denial.");
})().catch(err=>{console.error(err);process.exitCode=1;});
