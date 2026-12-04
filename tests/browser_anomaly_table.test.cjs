const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync('browser-extension/agent-browser.js','utf8');
const ORDER='00070000041';
const CARD='ANOMALIISC-973101';
const PRODUCT='Ароматизатор Вымышленный (Мята)';
const BARCODE='9000000001234';
function el(tag, text, attrs={}, children=[]){
  const x={parentElement:null,previousElementSibling:null,innerText:text,children,
    getAttribute:k=>attrs[k]??null,hasAttribute:k=>k in attrs,matches:s=>s.split(',').some(t=>t===tag || t===`[role="${attrs.role}"]`),
    getClientRects:()=>attrs.hidden?[]:[{}],closest:()=>null,
    querySelectorAll:()=>children};
  children.forEach((child,i)=>{child.parentElement=x;child.previousElementSibling=children[i-1]??null});
  return x;
}
function fixture({headers=['Баркод','Идентификатор заказа','Тип'], rows=[[BARCODE,ORDER,'Возврат']],
                  heading='Комбинированный поиск', hidden=false, blocked=false,
                  rowCount, before='', closed=false, twoTables=false}={}){
  const tr=el('tr','',{},headers.map(h=>el('th',h)));
  const data=rows.map(r=>el('tr','',{},r.map(value=>el('td',value))));
  const table=el('table','',rowCount?{'aria-rowcount':String(rowCount)}:hidden?{hidden:true}:{},[tr,...data]);
  const second=twoTables?el('table','',{},[tr,...data]):null;
  const body=el('body',[
    CARD, closed?'Переоткрыть':'В работе','Укажите СЦ, с которого вы обращаетесь:','СЦ Дзержинский',
    'Наименование товара:',PRODUCT,'Идентификатор(ы):',BARCODE,'Комментарии 1',heading,
    'Лишний приватный комментарий',blocked?'Доступ запрещён':'',
  ].join('\n'),{},[el('p',heading),table,...(second?[el('p',heading),second]:[])]);
  const c=vm.createContext({URL,location:{href:'https://st.yandex-team.ru/'+CARD+'?secret=not-forwarded'},
    getComputedStyle:()=>({visibility:'visible'}),
    document:{body,querySelector:()=>null,querySelectorAll:()=>second?[table,second]:[table]}});
  const api=vm.runInContext(source+'\nMaleniaBrowser',c);
  return {api, c};
}
test('exact visible column preserves leading zeros, never returns barcode, query or comments',()=>{
 const out=fixture().api.trackerAnomalyInPage();
 assert.equal(out.url,'https://st.yandex-team.ru/'+CARD);
 assert.equal(out.tracker_order_table.order_ids[0],ORDER);
 assert.match(out.text,/Мята/);
 assert.doesNotMatch(JSON.stringify(out),new RegExp(BARCODE+'|not-forwarded|приватный комментарий'));
});
test('finds order column regardless of its position',()=>{
 const out=fixture({headers:['Идентификатор заказа','Тип','Баркод'],rows:[[ORDER,'Возврат',BARCODE]]}).api.trackerAnomalyInPage();
 assert.equal(out.tracker_order_table.order_ids[0],ORDER);
});
test('rejects unrelated, hidden, incomplete, ambiguous, and denied results',()=>{
 for(const args of [{headers:['Баркод','Тип','Идентификатор(ы)']},{heading:'Другая таблица'},
                     {hidden:true},{blocked:true},{rowCount:8},{rows:[[BARCODE,ORDER]]},
                     {rows:[[BARCODE,ORDER,'Возврат'],[BARCODE,'00070000042','Возврат']]},{twoTables:true}]){
  const out=fixture(args).api.trackerAnomalyInPage();
  assert.ok(out.error,JSON.stringify(args));
  assert.ok(!out.tracker_order_table);
 }
});
test('closed marker is preserved and the access dialog rejects typing and clicking',()=>{
 const {api,c}=fixture({closed:true});
 assert.match(api.trackerAnomalyInPage().text,/Переоткрыть/);
 c.document.querySelector=()=>({closest:()=>({innerText:'Доступ запрещён'}),matches:()=>false,
   getAttribute:()=>'',innerText:'Отправить',focus:()=>assert.fail('typed'),click:()=>assert.fail('clicked')});
 assert.equal(api.clickInPage(1,'отправить').error,'access_required');
 assert.equal(api.typeInPage(1,'synthetic',true).error,'access_required');
});
