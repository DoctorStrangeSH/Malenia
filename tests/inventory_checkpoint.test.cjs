const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const {webcrypto}=require('node:crypto');
const {createRequire}=require('node:module');
const ts=createRequire(path.resolve(__dirname,'../desktop/package.json'))('typescript');
const source=ts.transpileModule(fs.readFileSync(path.resolve(__dirname,'../desktop/src/inventoryCheckpoint.ts'),'utf8'),
  {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const api={};
vm.runInNewContext(source,{exports:api,URL,TextEncoder,crypto:webcrypto});
const pending={v:1,cursor:2,year:2026,writes:true,phase:'running'};
test('canonicalizes exact sheet selection without putting the sheet URL on disk',async()=>{
  const base='https://docs.google.com/spreadsheets/d/demo_opaque/edit';
  const key=await api.inventoryCheckpointKey(base+'?gid=003',2026);
  assert.match(key,/^malenia:inventory-lookup:v1:[0-9a-f]{64}$/);
  assert.equal(key,await api.inventoryCheckpointKey(base+'?gid=3&usp=sharing',2027));
  assert.notEqual(key,await api.inventoryCheckpointKey(base+'?gid=4',2026));
  for(const url of [base,base+'?gid=3&gid=4',base.replace('docs.google.com','example.test')+'?gid=3'])
    assert.equal(await api.inventoryCheckpointKey(url,2026),null);
});
test('retains unresolved writes but not sensitive payloads or malformed cursors',()=>{
  const decoded=api.decodeInventoryCheckpoint(JSON.stringify({...pending,products:['private'],ticket_url:'private'}));
  assert.deepEqual({...decoded},pending);
  assert.equal(api.needsWriteReview(decoded),true);
  assert.equal(api.needsWriteReview({...pending,phase:'write_unconfirmed'}),true);
  assert.equal(api.needsWriteReview({...pending,writes:false}),false);
  assert.equal(api.needsWriteReview({...pending,phase:'result'}),false);
  for(const raw of ['bad',JSON.stringify({...pending,v:0}),JSON.stringify({...pending,cursor:-1}),
                    JSON.stringify({...pending,year:null}),JSON.stringify({...pending,phase:'write_unconfirmed',writes:false})])
    assert.equal(api.decodeInventoryCheckpoint(raw),null);
});
