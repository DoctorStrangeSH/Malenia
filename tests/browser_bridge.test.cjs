const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../browser-extension/popup.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
function popup(url = 'https://example.com/orders?secret=remove#private', pageDocument = null, fetchImpl = undefined, sharedFixture = null) {
  const nodes = Object.fromEntries(['status', 'share', 'shareAll', 'retry', 'inspect', 'auditStatus'].map(id => [id, {
    disabled: true, textContent: '', className: '', handlers: {},
    addEventListener(type, callback) { this.handlers[type] = callback; }
  }]));
  const calls = [], timers = new Map();
  let sequence = 0, queries = 0;
  const chrome = {
    runtime: {lastError: null, sendNativeMessage(host, message, callback) { calls.push({host, message, callback}); }},
    tabs: {async query() { queries++; return [{id: 7, title: 'x'.repeat(400), url}]; }},
    storage: {session: {remove: async k => {delete sharedFixture[k]}, set: async fields => Object.assign(sharedFixture, fields)}},
    scripting: {async executeScript({func}) {if(sharedFixture) return [{documentId:'doc-1',result:true}]; if (pageDocument) return [{result:vm.runInNewContext("("+func.toString()+")()", {document:pageDocument})}];return [{result:{title:'Orders',table_headers:['Order ID','Status'],search_labels:['Search'],has_aria_grid:true,virtualized:false,login_required:false}}];}}
  };
  vm.runInNewContext(source, {document: {getElementById: id => nodes[id]}, chrome, URL, URLSearchParams,
    crypto: {randomUUID: () => 'request-id'}, ...(fetchImpl ? {fetch: fetchImpl, AbortController} : {}),
    setTimeout: callback => {timers.set(++sequence, callback); return sequence;},
    clearTimeout: id => timers.delete(id)});
  return {nodes, calls, timers, get queries() {return queries;},
    async reply(index, response, error) {
      chrome.runtime.lastError = error ? {message: error} : null;
      calls[index].callback(response);
      chrome.runtime.lastError = null;
      await flush();
    }, async click(id) {nodes[id].handlers.click(); await flush();},
    async timeout() {for (const [id, callback] of [...timers]) {timers.delete(id); callback();} await flush();}
  };
}
const hello = {ok: true, host: 'com.malenia.browser'};

test('diagnostics count unlabelled controls and inspect accessible frame/shadow structure without values',async()=>{
  const input = attrs => ({
    getAttribute:name=>attrs[name] || null,
    getClientRects:()=>[{}], getBoundingClientRect:()=>({width:100}),
    get value(){throw Error('Input values must never be read');}
  });
  const controls='input, textarea, [role=searchbox], [role=combobox]';
  const root = nodes => ({title:'Asgard',querySelector:()=>null,
    querySelectorAll:selector=>nodes[selector] || []});
  const shadow = root({[controls]:[input({'aria-label':'Штрихкод коробки'})]});
  const frame = root({[controls]:[input({placeholder:'Внешний ID заказа'})]});
  const doc = root({[controls]:[input({type:'text'}),input({type:'password'})],
    'iframe,frame':[{contentDocument:frame},{contentDocument:null}],
    '*':[{shadowRoot:shadow}]});
  const p=popup('https://example.com/search',doc);
  await p.reply(0,hello);await p.click('inspect');
  const page=p.calls[1].message.page;
  assert.equal(page.structure.inputs,3);
  assert.equal(page.structure.unlabelled_inputs,1);
  assert.equal(page.structure.frames,2);
  assert.equal(page.structure.inaccessible_frames,1);
  assert.equal(page.structure.shadow_roots,1);
  assert.deepEqual(Array.from(page.search_labels),[
    '[поле без подписи: text]','Внешний ID заказа','Штрихкод коробки']);
  assert.equal('text' in page,false);
});

test('sharing Sheets preserves the selected worksheet but strips other parameters',async()=>{
  for (const action of ['share','shareAll']) {
    const p = popup('https://docs.google.com/spreadsheets/d/example123/edit?token=secret#gid=42');
    await p.reply(0,hello);
    await p.click(action);
    assert.equal(p.calls[1].message.tab.url,'https://docs.google.com/spreadsheets/d/example123/edit?gid=42');
  }
  for (const url of [
    'https://docs.google.com.evil/spreadsheets/d/example123/edit#gid=42',
    'https://docs.google.com/spreadsheets/d/example123/edit?gid=1#gid=2',
    'https://docs.google.com/spreadsheets/d/example123/edit#gid=secret'
  ]) {
    const p = popup(url); await p.reply(0,hello); await p.click('share');
    assert.doesNotMatch(p.calls[1].message.tab.url,/[?#]/);
  }
});

test('hello and manual reconnect never read or share a tab', async () => {
  const p = popup();
  assert.equal(p.calls[0].message.type, 'hello');
  assert.equal(p.queries, 0);
  await p.reply(0, hello);
  assert.equal(p.nodes.share.disabled, false);
  await p.click('retry');
  assert.equal(p.calls[1].message.type, 'hello');
  assert.equal(p.nodes.share.disabled, true);
  await p.reply(1, hello);
  assert.equal(p.queries, 0);
  assert.equal(p.nodes.share.disabled, false);
});

test('missing host is actionable and explicit reconnect recovers', async () => {
  const p = popup();
  await p.reply(0, null, 'Specified native messaging host not found.');
  assert.match(p.nodes.status.textContent, /не найден/);
  assert.equal(p.nodes.share.disabled, true);
  assert.equal(p.nodes.retry.disabled, false);
  await p.click('retry');
  await p.reply(1, hello);
  assert.equal(p.nodes.share.disabled, false);
  assert.equal(p.queries, 0);
});

test('forbidden host is distinguished without printing raw errors', async () => {
  const p = popup();
  await p.reply(0, null, 'Access to the specified native messaging host is forbidden. secret=value');
  assert.match(p.nodes.status.textContent, /Браузер запретил/);
  assert.doesNotMatch(p.nodes.status.textContent, /secret=value/);
});

test('timeout unblocks retry and late callbacks cannot revive stale state', async () => {
  const p = popup();
  await p.timeout();
  assert.match(p.nodes.status.textContent, /5 секунд/);
  assert.equal(p.nodes.retry.disabled, false);
  await p.click('retry');
  await p.reply(0, hello);
  assert.equal(p.nodes.share.disabled, true);
  await p.reply(1, hello);
  assert.equal(p.nodes.share.disabled, false);
});

test('explicit share strips URL secrets, bounds title and sends once', async () => {
  const p = popup(); await p.reply(0, hello);
  await p.click('share'); await p.click('share');
  assert.equal(p.queries, 1);
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[1].message.tab.url, 'https://example.com/orders');
  assert.equal(p.calls[1].message.tab.title.length, 300);
  await p.reply(1, {ok: true});
  assert.equal(p.nodes.share.disabled, false);
});

test('sharing open tabs requires a click and sends sanitized metadata only', async () => {
  const p = popup();
  assert.equal(p.queries, 0);
  await p.reply(0, hello);
  assert.equal(p.nodes.shareAll.disabled, false);
  await p.click('shareAll');
  assert.equal(p.queries, 1);
  assert.equal(p.calls[1].message.type, 'share_active_tab');
  assert.equal(p.calls[1].message.tab.url, 'https://example.com/orders');
  assert.equal(p.calls[1].message.tab.title.length, 300);
  await p.reply(1, {ok:true});
  assert.match(p.nodes.status.textContent, /Передано вкладок: 1/);
});

test('uncertain share is never resent by reconnect', async () => {
  const p = popup(); await p.reply(0, hello); await p.click('share');
  await p.timeout();
  assert.match(p.nodes.status.textContent, /могла сохраниться/);
  assert.equal(p.nodes.share.disabled, true);
  await p.click('retry'); await p.reply(2, hello);
  assert.equal(p.calls.filter(c => c.message.type === 'share_active_tab').length, 1);
  assert.equal(p.queries, 1);
});

for (const url of ['file:///private/file', 'https://user:password@example.com/orders']) {
  test('unsafe URL is rejected without forwarding it: ' + new URL(url).protocol, async () => {
    const p = popup(url); await p.reply(0, hello); await p.click('share');
    assert.equal(p.calls.length, 1);
    assert.equal(p.nodes.share.disabled, false);
    assert.doesNotMatch(p.nodes.status.textContent, /password|private/);
  });
}

test('malformed handshake does not enable sharing', async () => {
  const p = popup(); await p.reply(0, {ok: true, host: 'unexpected'});
  assert.equal(p.nodes.share.disabled, true);
  assert.equal(p.nodes.retry.disabled, false);
});

test('page inspection requires explicit user click and never reads on handshake', async () => {
  const p = popup();
  assert.equal(p.queries, 0);
  await p.reply(0, hello);
  assert.equal(p.queries, 0);
  await p.click('inspect');
  assert.equal(p.queries, 1);
  assert.equal(p.calls[1].message.type, 'inspect_capabilities');
  assert.equal(p.calls[1].message.page.url, 'https://example.com/orders');
  assert.deepEqual(Array.from(p.calls[1].message.page.table_headers), ['Order ID','Status']);
  assert.equal('text' in p.calls[1].message.page, false);
  await p.reply(1, {ok:true, type:'capabilities_inspected', persisted:false});
  assert.match(p.nodes.status.textContent, /Структурная диагностика завершена/);
});

test('structural diagnostics resolve the full native DataLens caption without reading a field value',async()=>{
 const full={getAttribute:name=>name==='title'?'ID заказа / ЛОТа / ТОТа / Тележки':null};
 const caption={textContent:'ID заказа…',getAttribute:()=>null,querySelector:()=>full};
 const input={getAttribute:()=>null,getClientRects:()=>[{}],getBoundingClientRect:()=>({width:100}),
   closest:()=>({querySelector:()=>caption}),get value(){throw Error('must not read values');}};
 const doc={title:'DataLens Orders',querySelector:()=>null,
   querySelectorAll:selector=>selector==='input, textarea, [role=searchbox], [role=combobox]'?[input]:[]};
 const p=popup('https://datalens.yandex-team.ru/dashboard',doc);
 await p.reply(0,hello);await p.click('inspect');
 assert.equal(p.calls[1].message.page.search_labels[0],'ID заказа / ЛОТа / ТОТа / Тележки');
 assert.equal(p.calls[1].message.page.structure.unlabelled_inputs,0);
});

test('when the browser blocks the native host, the popup talks to the running app', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => { requests.push({url, init}); return {ok: true, status: 200, async json() { return {...hello, transport: 'http'}; }}; };
  const p = popup(undefined, null, fetchImpl);
  await p.reply(0, null, 'Specified native messaging host not found.');
  await flush();
  assert.equal(requests[0].url, 'http://127.0.0.1:8765/v1/extension/message');
  assert.equal(JSON.parse(requests[0].init.body).type, 'hello');
  assert.match(p.nodes.status.textContent, /через приложение/);
  assert.equal(p.nodes.share.disabled, false);
});

test('app fallback failure keeps the original actionable message', async () => {
  const p = popup(undefined, null, async () => { throw new TypeError('Failed to fetch'); });
  await p.reply(0, null, 'Specified native messaging host not found.');
  await flush();
  assert.match(p.nodes.status.textContent, /не найдена/);
});

test('temporary read exists only after explicit single-tab share and bridge acknowledgement',async()=>{
 const storage={};
 const p=popup('https://example.com/orders?token=not-for-app',null,undefined,storage);
 await p.reply(0,{...hello,capabilities:['read_shared_tab']});
 assert.deepEqual(storage,{});
 await p.click('shareAll'); await p.reply(1,{ok:true});
 assert.deepEqual(storage,{});
 await p.click('share');
 assert.deepEqual(storage,{});
 assert.equal(p.calls[2].message.tab.url,'https://example.com/orders');
 await p.reply(2,{ok:true});
 const selected=storage.maleniaSharedRead;
 assert.equal(selected.tabId,7);
 assert.equal(selected.documentId,'doc-1');
 assert.equal(selected.url,'https://example.com/orders');
 assert.equal('text' in selected,false);
 assert.match(p.nodes.status.textContent,/Прочитай переданную вкладку/);
});
