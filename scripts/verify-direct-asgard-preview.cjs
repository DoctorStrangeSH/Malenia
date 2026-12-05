const {JSDOM}=require("jsdom");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const code=fs.readFileSync("browser-extension/agent-browser.js","utf8");
const root="https://asgard.market.yandex-team.ru", order="00070000041";
const input='<main><form method="get" action="/orders"><input type="search" placeholder="Заказ" name="order"><input name="other" placeholder="Другое поле"></form></main>';
async function fixture(kind){
 let dom,opens=[],closed=0;
 function load(url){
  opens.push(url);
  if(["redirect","redirect-wrong","redirect-denied","redirect-foreign"].includes(kind)&&new URL(url).search){
   assert.deepEqual([...new URL(url).searchParams],[["order",order]]);
   url=(kind==="redirect-foreign"?"https://elsewhere.test":root)+"/order/4711";
  }
  const page=new URL(url);
  let html, text="";
  if(kind==="blocked"){
   html='<form method="post"><label>Тикет<input name="ticket"></label><button>Отправить</button></form>';
   text="Доступ запрещён\nУкажите обоснование";
  } else if(page.pathname==="/orders"&&!page.search){html=kind==="post"?input.replace('method="get"','method="post"'):input;}
  else if(page.pathname==="/orders"){
   assert.equal(page.searchParams.get("order"),order);
   const other='<tr><td><a href="/order/4712">00070000042</a></td></tr>';
   const row='<tr><td><a href="/order/4711">'+order+'</a></td></tr>';
   html='<main><table><thead><tr><th>Номер заказа</th></tr></thead><tbody>'+other+(kind==="wrong"?"":kind==="dup"?row+row:row)+'</tbody></table></main>';
   text="Заказы";
   if(kind==="direct-view"){
    html='<main></main>';
    text="RU Заказ "+order+"\nСостав заказа\nТестовый товар\nSSKU: 70001\nКомментарии по заказу";
   }
  }else{
   assert.equal(page.pathname,"/order/4711");
   html='<main></main>';
   text="Личные поля не возвращаются\n"+(["card-denial","redirect-denied"].includes(kind)?"Доступ запрещён":
      "RU Заказ "+(kind==="redirect-wrong"?"00070000042":order)+"\nСостав заказа\nТестовый товар\nSSKU: 70001\nКомментарии по заказу\nСкрытый комментарий");
  }
  dom?.window.close();
  dom=new JSDOM(html,{url,runScripts:"outside-only"});
  Object.defineProperty(dom.window.HTMLElement.prototype,"innerText",{get(){return this.textContent}});
  dom.window.HTMLElement.prototype.getClientRects=function(){return [{}]};
  Object.defineProperty(dom.window.document.body,"innerText",{value:text});
 }
 const chrome={
  permissions:{async contains(){return kind!=="no-permission"}},
  tabs:{async create({url,active}){assert.equal(active,false);load(url);return {id:21}},
        async get(){return {id:21,status:"complete",url:dom.window.location.href}},
        async update(_,payload){load(payload.url)},async remove(){closed++}},
  scripting:{async executeScript({func,args}){dom.window.args=args;return [{result:dom.window.eval("("+func.toString()+")(...args)")}]}}
 };
 const ctx={URL,chrome,module:{exports:{}},setTimeout:(fn)=>setTimeout(fn,1),Date};
 vm.createContext(ctx);vm.runInContext(code,ctx);
 try{
  const result=await ctx.module.exports.perform({action:"lookup_direct_asgard",args:{order,search_url:root+"/orders"}});
  return {result,opens,closed};
 }finally{dom?.window.close()}
}
(async()=>{
 const hit=await fixture("ok");
 assert.match(hit.result.text,/Тестовый товар/);
 assert.doesNotMatch(hit.result.text,/Скрытый комментарий|Личные поля/);
 assert.equal(hit.opens.length,3);assert.equal(hit.closed,1);
 for(const kind of ["redirect","direct-view"]){
  const got=await fixture(kind);
  assert.match(got.result.text,/Тестовый товар/,kind);
  assert.equal(got.opens.length,2,kind);
 }
 for(const [kind,error,nav] of [["blocked","access_required",1],["post","asgard_search_section_unconfirmed",1],
  ["wrong","asgard_results_unconfirmed",2],["dup","asgard_results_unconfirmed",2],
  ["card-denial","access_required",3],["no-permission","site_not_allowed",0],
  ["redirect-wrong","asgard_order_unconfirmed",2],["redirect-denied","access_required",2],
  ["redirect-foreign","asgard_navigation_unconfirmed",2]]){
   const got=await fixture(kind);
   assert.equal(got.result.error,error,kind);assert.equal(got.opens.length,nav,kind);
 }
 console.log("12 direct order DOM cases: exact ID, direct response or redirect, denial, wrong destination, GET only.");
})().catch(err=>{console.error(err);process.exitCode=1;});
