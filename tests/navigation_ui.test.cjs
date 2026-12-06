const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = fs.readFileSync(path.resolve(__dirname, '../desktop/src/App.tsx'), 'utf8');

test('chat is the default workspace with four calm destinations', () => {
  assert.match(app, /label="Чат" active=\{page==="ai"\}/);
  assert.match(app, /useState<Page>\("ai"\)/);
  assert.match(app, /label="Инструменты"/);
  assert.match(app, /label="Память"/);
  assert.match(app, /label="Настройки"/);
  assert.match(app, />Подключения<\/button>/);
  assert.match(app, />Модели ИИ<\/button>/);
  assert.match(app, />Сервер<\/button>/);
  assert.doesNotMatch(app, /<Nav[^\n]*label="Проверка заказа"/);
  assert.doesNotMatch(app, /<Nav[^\n]*label="Список заказов"/);
  assert.match(app, /Новый чат/);
});

test('queued tasks are never presented as automatically executed', () => {
  assert.match(app, /Сохранены, но ещё не выполняются автоматически/);
  assert.match(app, /не запускаются автоматически/);
});

test('daily navigation separates tools, memory and settings without a task queue', () => {
  assert.doesNotMatch(app, /<Nav[^\n]*label="Задания"/);
  assert.doesNotMatch(app, /<Nav[^\n]*label="Навыки"/);
  assert.match(app, /aria-label="Знания и навыки"/);
  assert.match(app, /aria-label="Разделы настроек"/);
  assert.match(app, /Дополнительные инструменты/);
  assert.match(app, />Инструкции<\/button>/);
  assert.doesNotMatch(app, /<Nav[^\n]*label="Проверка ИНВенты"/);
});

test('sources page is reachable and shows truthful connection state', () => {
  assert.match(app, /onClick=\{\(\)=>setPage\("connections"\)\}>Подключения/);
  assert.match(app, /Google Sheets · Инвентаризация/);
  assert.match(app, /Отдельная авторизация Malenia/);
  assert.match(app, /Вкладка передана · требуется тест/);
  assert.doesNotMatch(app, /Дашборд пока не читается приложением/);
  assert.match(app, /ручная передача любых HTTPS-вкладок/);
  assert.match(app, /автоматический обход — последовательно прочитать три явно разрешённых домена/);
  assert.match(app, /<BrowserSetup/);
});


test('Google Sheets onboarding explains editor access and calls the native connector', () => {
  assert.match(app, /Google OAuth Desktop Client ID/);
  assert.match(app, /Запрашивается доступ на чтение и редактирование Google Sheets/);
  assert.match(app, /connect_google_sheets/);
  assert.match(app, /get_google_sheets_status/);
  assert.doesNotMatch(app, /invoke[^\n]*read_google_sheet/);
  assert.match(app, /disconnect_google_sheets/);
  assert.match(app, /При запросе подтвердите доступ на редактирование/);
  assert.doesNotMatch(app, /write_google_sheet|update_google_sheet/);
  assert.match(app, /!sheetUrl\?<div className="work-empty">[^\n]*Передайте таблицу из браузера[^\n]*Использовать эту вкладку/);
  assert.doesNotMatch(app, /Проверить первый заказ|Проверить следующую партию/);
  assert.doesNotMatch(app, /1zPgIA_Au6J8_NEAPsTZo1TLkfFJYUTYKxtIwUWRHS30/);
});


test('expired Google refresh tokens return the user to a safe reauthorization flow', () => {
  assert.match(app, /reauthorization_required/);
  assert.match(app, /sheetsStatus\.status==="reauthorization_required"/);
  assert.match(app, /result\.client_id/);
  assert.match(app, /Требуется повторная авторизация/);
});


test('offline order-checking skill is reachable and has no write actions', () => {
  assert.doesNotMatch(app, /<Nav[^\n]*label="Проверка заказа"/);
  assert.match(app, /<OrderCheckPage connected=\{connected\}\/>/);
  const order = fs.readFileSync(path.resolve(__dirname, '../desktop/src/OrderCheckPage.tsx'), 'utf8');
  assert.match(order, /invoke<Preview>\("preview_order"/);
  assert.match(order, /"В пути"/);
  assert.match(order, /"Принят на ФФ"/);
  assert.match(order, /outcome\?\.comment/);
  assert.match(order, /ничего не отправляет в эти системы/);
  assert.match(order, /Строка в ИНВенте не изменена/);
  assert.doesNotMatch(order, /update_sheet|write_sheet|fetch\(/);
});


test('bulk Excel preview preserves source read-only and escapes formulas', () => {
  assert.doesNotMatch(app, /<Nav[^\n]*label="Список заказов"/);
  assert.doesNotMatch(app, /<OrderBatchPage connected=\{connected\}\/>/);
  const bulk = fs.readFileSync(path.resolve(__dirname, '../desktop/src/OrderBatchPage.tsx'), 'utf8');
  assert.match(bulk, /invoke<BatchResponse>\("preview_order_batch"/);
  assert.match(bulk, /navigator\.clipboard\.writeText\(report\(batch\)\)/);
  assert.match(bulk, /Ни одна строка в исходном Excel не изменена/);
  assert.match(bulk, /Максимум 100|максимум 100|100 строк/);
  assert.match(bulk, /safeCell/);
  assert.doesNotMatch(bulk, /write_google_sheet|update_google_sheet|fetch\(/);
});


test('bulk paste rejects incomplete source evidence rather than silently ignoring it', () => {
  const bulk = fs.readFileSync(path.resolve(__dirname, '../desktop/src/OrderBatchPage.tsx'), 'utf8');
  assert.match(bulk, /\(scanned\|\|sc\|\|result\).*\(!scanned\|\|!sc\|\|!result\)/);
  assert.match(bulk, /для скана нужны все три поля/);
  assert.match(bulk, /!status&&\(box\|\|history\|\|issued\)/);
  assert.match(bulk, /status!=="В пути"&&\(box\|\|history\|\|issued\)/);
  assert.match(bulk, /ID коробки и расширенная история допустимы только/);
});

test('browser workspace shows aggregate-only completed audit with no source rows', () => {
  assert.match(app, /browser_audit:BrowserAudit\|null/);
  assert.match(app, /audit=\{data\?\.browser_audit\?\?null\}/);
  assert.match(app, /data-testid="browser-audit-summary"/);
  assert.match(app, /audit\.summary\.found/);
  assert.match(app, /audit\.summary\.in_progress/);
  assert.match(app, /audit\.summary\.manual_review/);
  assert.match(app, /только предложения, не изменения статусов/);
  const native = fs.readFileSync(path.resolve(__dirname, '../desktop/src-tauri/src/main.rs'), 'utf8');
  assert.match(native, /\/v1\/browser\/audit-summary/);
  assert.match(native, /browser_audit, browser_audit_job, permissions/);
});

test('desktop audit launch is a real command with visible queued and running states',()=>{
  assert.match(app, /invoke\("request_browser_audit"\)/);
  assert.match(app, /data-testid="browser-audit-runner"/);
  assert.match(app, /job\?\.status==="pending"/);
  assert.match(app, /job\?\.status==="running"/);
  assert.match(app, /onRequested\(\)/);
  const native=fs.readFileSync(path.resolve(__dirname,'../desktop/src-tauri/src/main.rs'),'utf8');
  assert.match(native, /fn request_browser_audit\(/);
  assert.match(native, /\/v1\/browser\/audit-request/);
  assert.match(native, /\/v1\/browser\/audit-job/);
});

test('inventory progress uses only the existing read-only job endpoint',()=>{
  const native=fs.readFileSync(path.resolve(__dirname,'../desktop/src-tauri/src/main.rs'),'utf8');
  const run=fs.readFileSync(path.resolve(__dirname,'../desktop/src/inventaRun.ts'),'utf8');
  assert.match(native,/fn current_browser_audit_job[^}]*api_get\(token, "\/v1\/browser\/audit-job"\)/);
  assert.match(native,/fn get_browser_audit_job[^}]*current_browser_audit_job\(&token\)/);
  assert.match(native,/tauri::generate_handler!\[[^\]]*get_browser_audit_job/);
  assert.match(run,/"get_browser_audit_job"/);
  assert.doesNotMatch(run,/"get_dashboard"/);
});

test('browser workspace displays safe progress without order identifiers',()=>{
  assert.match(app,/data-testid="browser-audit-progress"/);
  assert.match(app,/job\.completed_sources/);
  assert.match(app,/job\.attention_sources/);
  assert.match(app,/job\.failed_role/);
  assert.match(app,/Обработано источников/);
});

test('shared browser tabs can be removed locally only after confirmation',()=>{
  assert.match(app,/invoke\("remove_shared_browser_tab",\{tabId:tab\.id\}\)/);
  assert.match(app,/window\.confirm\(/);
  assert.match(app,/Вкладка в браузере останется открытой/);
  assert.match(app,/Убрать из Малении/);
  const native=fs.readFileSync(path.resolve(__dirname,'../desktop/src-tauri/src/main.rs'),'utf8');
  assert.match(native,/fn remove_shared_browser_tab\(/);
  assert.match(native,/\.delete\(format!\("http:\/\//);
  assert.match(native,/v1\/browser\/tabs\/\{tab_id\}/);
});

test('whole-sheet review has one primary start and an explicit confirmed restart',()=>{
  assert.match(app,/onClick=\{\(\)=>void runner\.start\(sheetUrl,confirmedDate\)\}/);
  assert.match(app,/Начать проверку/);
  assert.match(app,/runner.pause\(\)/);
  assert.match(app,/window\.confirm\("Начать проверку выбранного листа заново[^\n]*runner\.restart\(sheetUrl,confirmedDate\)/);
  assert.doesNotMatch(app,/check_first_inventa_order|checkFirstOrder|checkOrderBatch/);
  assert.match(app,/selectedSheet=\{selectedSheet\} onSelectSheet=\{setSelectedSheet\}/);
});

test('skills are a first-class reviewed workspace not an inventory-only workflow',()=>{
  assert.match(app,/onClick=\{\(\)=>setPage\("skills"\)\}>Инструкции/);
  assert.match(app,/<SkillsPage connected=\{connected\} onApply=/);
  const chat=fs.readFileSync(path.resolve(__dirname,'../desktop/src/Chat.tsx'),'utf8');
  assert.match(chat,/instruction: instruction \?/);
  const skills=fs.readFileSync(path.resolve(__dirname,'../desktop/src/SkillsPage.tsx'),'utf8');
  assert.match(skills,/get_skills/);
  assert.match(skills,/skill_action/);
  assert.match(skills,/Сохранить черновик/);
  assert.match(skills,/Утвердить/);
  assert.match(skills,/Применить в чате/);
});

test('assistant conversation stays mounted while tools and settings are open',()=>{
  assert.match(app, /<div hidden=\{page!=="ai"\} className="chat-host"><Chat /);
});

test('assistant routes only reach the agent through the restricted bridge',()=>{
  const native=fs.readFileSync(path.resolve(__dirname,'../desktop/src-tauri/src/main.rs'),'utf8');
  assert.match(native,/fn agent_api\(/);
  assert.match(native,/\["\/v1\/assistant", "\/v1\/ai\/", "\/v1\/server"\]/);
  assert.match(native,/ensure_registered/);
  const chat=fs.readFileSync(path.resolve(__dirname,'../desktop/src/Chat.tsx'),'utf8');
  assert.doesNotMatch(chat,/dangerouslySetInnerHTML/);
  const markdown=fs.readFileSync(path.resolve(__dirname,'../desktop/src/Markdown.tsx'),'utf8');
  assert.doesNotMatch(markdown,/dangerouslySetInnerHTML|innerHTML/);
});
