const assert=require("node:assert/strict");
const readline=require("node:readline");
const asgard=require("./verify-asgard-orders-ui.cjs").fixture;
const tracker=require("./verify-inventory-tracker.cjs").fixture;
// All pages and values are fixtures. The real Python orchestrator sends only
// the two read operations below; nothing reaches a network or a work system.
const lines=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
(async()=>{
 for await(const line of lines){
   const {scenario,action,args}=JSON.parse(line);
   assert.equal(args.order,"00070000041");
   if(action==="lookup_direct_asgard"){
     assert.equal(args.search_url,"https://asgard.market.yandex-team.ru/");
     const reply=await asgard(scenario);
     if(["search-verb","outline-magnifier","delayed-enable"].includes(scenario)){
       assert.deepEqual(reply.calls,["Заказ","search"]);
       assert.equal(reply.close,1);
     }else{
       assert.ok(!reply.calls.includes("search"));
     }
     process.stdout.write(JSON.stringify(reply.result)+"\n");
   }else{
     assert.equal(action,"lookup_inventory_tracker");
     assert.ok(["search-verb","outline-magnifier","delayed-enable"].includes(scenario));
     assert.equal(args.search_url,"https://st.yandex-team.ru/search");
     const reply=await tracker("ok");
     assert.equal(reply.opens.length,3);
     process.stdout.write(JSON.stringify(reply.result)+"\n");
   }
 }
})().catch(err=>{console.error(err);process.exit(1);});
