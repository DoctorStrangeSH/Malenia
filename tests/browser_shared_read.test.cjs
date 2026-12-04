const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const source=readFileSync('browser-extension/agent-browser.js','utf8');
const expected='https://example.com/a?secret=excluded';
function fixture({value=expected, doc='one', revoked=false, expired=false, missing=false}={}){
 const calls=[];
 const selection={tabId:7,documentId:'one',expected,url:'https://example.com/a',expires:Date.now()+(expired?-100:5000)};
 const chrome={storage:{session:{get:async key=>missing?{}:{[key]:selection}}},
  tabs:{get:async id=>({id,url:value}),update:()=>assert.fail('changed tab'),create:()=>assert.fail('opened tab')},
  scripting:{executeScript:async ({target,func,args})=>{
   calls.push(target);
   if(revoked||doc!=='one')throw Error('not available');
   const result=vm.runInNewContext('('+func.toString()+')(...args)',{args,location:{href:value},
    document:{querySelector:()=>null,body:{innerText:'Фиолетовый маяк 712'}}});
   return [{documentId:doc,result}];
  }}};
 const c=vm.createContext({chrome,URL});
 const api=vm.runInContext(source+'\nMaleniaBrowser',c);
 return {calls,api};
}
test('reads only exact shared document, returns text but not raw URL',async()=>{
 const {calls,api}=fixture();
 const result=await api.perform({action:'read_shared',args:{url:'https://example.com/a'}});
 assert.match(result.text,/маяк 712/);
 assert.equal(result.url,'https://example.com/a');
 assert.equal(JSON.stringify(calls),JSON.stringify([{tabId:7,documentIds:['one']}]));
});
test('refuses expired, redirected, reloaded and unshared pages',async()=>{
 for(const args of [{value:'https://example.com/b'},{doc:'two'},{revoked:true},{expired:true},{missing:true}]){
  const {api}=fixture(args);
  const result=await api.perform({action:'read_shared'});
  assert.ok(result.error);
  assert.equal(result.text,undefined);
 }
 const {api,calls}=fixture();
 assert.equal((await api.perform({action:'read_shared',args:{url:'https://example.com/b'}})).error,'shared_tab_mismatch');
 assert.equal(calls.length,0);
 assert.equal((await api.perform({action:'oops'})).error,'unknown_action');
});
