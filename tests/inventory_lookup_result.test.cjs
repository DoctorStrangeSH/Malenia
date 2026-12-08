const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const ts=require("../desktop/node_modules/typescript");
const src=fs.readFileSync(path.join(__dirname,"../desktop/src/inventoryLookupResult.ts"),"utf8");
const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const out={};
new Function("exports",js)(out);
const {describeLookup,lookupComplete,needsLookupWriteReview}=out;

test("Asgard form error does not imply an empty search result or running Tracker",()=>{
  const result=describeLookup({outcome:"asgard_order_field_missing",tracker_checked:false,source_row:2},false);
  assert.deepEqual(result.stages.map(x=>x.text),["Состав не подтверждён","Поиск не запускался","Без записи"]);
  assert.match(result.nextAction,/Заказы/);
  assert.equal(result.complete,false);
});
test("Tracker denial preserves confirmed Asgard structure without asserting no match",()=>{
  const result=describeLookup({outcome:"access_required",tracker_checked:false,blocked_source:"tracker",products:[{}]},false);
  assert.deepEqual(result.stages.map(x=>x.text),["Состав заказа подтверждён","Сверка не подтверждена","Без записи"]);
  assert.match(result.nextAction,/непроверенной/);
});
test("confirmed absence differs from no direct orders or an unsupported outcome",()=>{
  const verified=describeLookup({outcome:"no_exact_match",tracker_checked:true,candidates_checked:0},false);
  assert.equal(verified.complete,true);
  assert.equal(verified.stages[1].text,"Проверено тикетов: 0");
  const empty=describeLookup({outcome:"no_more_direct_orders",tracker_checked:false},false);
  assert.equal(empty.ended,true);
  assert.equal(empty.stages[1].text,"Поиск не запускался");
  assert.equal(lookupComplete("new_unknown",true),false);
});
test("missing and unrecognized write receipts both require review, never say unchanged",()=>{
  for(const code of [undefined,"naming_write_unconfirmed","new_receipt","toString"]){
    assert.equal(needsLookupWriteReview(true,code),true);
    assert.equal(describeLookup({outcome:"exact_match",tracker_checked:true,sheet_write:code},true).stages[2].text,"Запись не подтверждена");
  }
  const skipped=describeLookup({outcome:"no_exact_match",tracker_checked:true,sheet_write:"name_not_confirmed"},true);
  assert.equal(skipped.stages[2].text,"Без изменений");
  assert.match(skipped.receipt,/ничего не записано/);
});

test("failed search only claims the Asgard tab is open after a positive handoff",()=>{
  const base={outcome:"asgard_search_state_changed",tracker_checked:false};
  const result=describeLookup({...base,asgard_tab_retained:true},false);
  assert.match(result.nextAction,/Вкладка Asgard оставлена открытой/);
  assert.equal(result.stages[1].text,"Поиск не запускался");
  assert.doesNotMatch(describeLookup(base,false).nextAction,/оставлена открытой/);
});

test("Asgard required-field rejection stays distinct from a missing order",()=>{
  const result=describeLookup({outcome:"asgard_search_fields_required",tracker_checked:false,asgard_tab_retained:true},false);
  assert.equal(result.complete,false);
  assert.equal(result.stages[1].text,"Поиск не запускался");
  assert.match(result.nextAction,/не принял введённый номер/);
  assert.match(result.nextAction,/Вкладка оставлена открытой/);
});
