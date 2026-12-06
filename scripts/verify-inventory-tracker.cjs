const {JSDOM}=require("jsdom");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const code=fs.readFileSync("browser-extension/agent-browser.js","utf8");
const root="https://st.yandex-team.ru", order="00070000041";
async function fixture(kind){
 let dom,opens=[],closed=0;
 function load(raw){
  opens.push(raw);
  const url=new URL(raw);
  let html;
  if(url.pathname==="/search"&&!url.search){
   html='<main><form method="'+(kind==="post"?"post":"get")+'" action="/search"><input type="search" placeholder="Поиск задач" name="query"></form></main>';
  }else if(url.pathname==="/search"){
   assert.deepEqual([...url.searchParams],[["query",order]]);
   const total=kind==="empty"?0:kind==="partial"?3:2;
   html='<main>Результаты поиска\nЗапрос: '+ (kind==="wrong-query"?"00070000042":order) +'\nВсего: '+total+'\n'
      +(total?'<a href="/ANOMALIISC-901">ANOMALIISC-901</a>\n<a href="/OTHER-51">OTHER-51</a>\n':'')
      +(kind==="next"?'<a rel="next" href="/search">Далее</a>':'')+'</main>';
  }else{
   assert.equal(url.pathname,"/ANOMALIISC-901");
   html=kind==="blocked"?'<main>Доступ запрещён<br><form method="post"><input name="reason"><button>Отправить</button></form></main>':
     '<main><div>ANOMALIISC-901\nУкажите СЦ, с которого вы обращаетесь:\nСЦ Дзержинский\nНаименование товара:\nТестовый товар\n</div>'
     +'<h2>Комбинированный поиск</h2>\n<table><tr><th>Баркод</th><th>Идентификатор заказа</th></tr>'
     +'<tr><td>00010001</td><td>'+order+'</td></tr></table>\n<div>Комментарии\nНе возвращаем примечания</div></main>';
  }
  dom?.window.close();
  dom=new JSDOM(html,{url:raw,runScripts:"outside-only"});
  Object.defineProperty(dom.window.HTMLElement.prototype,"innerText",{get(){return this.textContent}});
  dom.window.HTMLElement.prototype.getClientRects=function(){return [{}]};
 }
 const chrome={
  permissions:{async contains(){return kind!=="permission"}},
  tabs:{async create({url,active}){assert.equal(active,false);load(url);return {id:21}},
        async get(){return {id:21,status:"complete",url:dom.window.location.href}},
        async update(_,payload){load(payload.url)},async remove(){closed++}},
  scripting:{async executeScript({func,args}){dom.window.args=args;return [{result:dom.window.eval("("+func.toString()+")(...args)")}]}}
 };
 const ctx={URL,chrome,module:{exports:{}},setTimeout:(fn)=>setTimeout(fn,1),Date};
 vm.createContext(ctx);vm.runInContext(code,ctx);
 try{
  const result=await ctx.module.exports.perform({action:"lookup_inventory_tracker",args:{order,search_url:root+"/search"}});
  return {result:JSON.parse(JSON.stringify(result)),opens,closed};
 }finally{dom?.window.close()}
}
module.exports={fixture};
if(require.main===module)(async()=>{
 const hit=await fixture("ok");
 assert.deepEqual(hit.result.keys,["ANOMALIISC-901"]);
 assert.deepEqual(hit.result.cards[0].tracker_order_table,{version:1,order_ids:[order]});
 assert.match(hit.result.cards[0].text,/Тестовый товар/);
 assert.doesNotMatch(hit.result.cards[0].text,/Не возвращаем|00010001/);
 assert.equal(hit.opens.length,3);assert.equal(hit.closed,1);
 const empty=await fixture("empty");
 assert.deepEqual(empty.result.keys,[]);assert.equal(empty.opens.length,2);
 for(const [kind,error,nav] of [["post","tracker_search_form_unconfirmed",1],
   ["partial","tracker_results_unconfirmed",2],["wrong-query","tracker_results_unconfirmed",2],
   ["next","tracker_results_unconfirmed",2],["blocked","access_required",3],["permission","site_not_allowed",0]]){
   const got=await fixture(kind);
   assert.equal(got.result.error,error,kind);assert.equal(got.opens.length,nav,kind);
 }
 console.log("8 Tracker DOM cases passed: exact query, candidates, denial, incomplete and paginated results.");
})().catch(err=>{console.error(err);process.exitCode=1;});
