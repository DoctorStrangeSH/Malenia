import {useEffect,useRef,useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {decodeInventoryCheckpoint,inventoryCheckpointKey,needsWriteReview,type InventoryCheckpoint} from "./inventoryCheckpoint";

const activeInventoryChecks=new Set<string>();

type SharedTab={id:string;title:string;url:string};
type Lookup={outcome:string;source_row?:number;tracker_checked:boolean;blocked_source?:string;
  candidates_checked?:number;sheet_write?:string;products?:{ssku:string;title:string}[];ticket_url?:string};

const labels:Record<string,string>={
  exact_match:"Подтверждена аномалия в одном тикете: совпали номер заказа, точное наименование и вариант товара, а также СЦ.",
  already_routed:"Нашла точное совпадение, но тикет уже передан по маршруту.",
  no_exact_match:"В результатах Трекера нет точного совпадения заказа, товара и СЦ.",
  ambiguous_match:"Совпадение неоднозначно. Не выбираю тикет наугад.",
  no_more_direct_orders:"Дальше нет готовых строк с прямыми номерами заказов.",
  asgard_search_form_unconfirmed:"Не распознала форму поиска Asgard. Это не означает, что заказа нет.",
  asgard_shared_tab_required:"Подключи открытую вкладку Asgard через «Поиск и сверка товара». Разрешение действует 15 минут.",
  asgard_shared_tab_changed:"Подключённая вкладка Asgard закрылась или изменилась. Открой «Заказы» и подключи эту вкладку заново.",
  asgard_order_field_missing:"На странице Asgard не найдено поле «Заказ».",
  asgard_order_field_ambiguous:"В Asgard найдено несколько подходящих полей «Заказ». Поиск не запускала.",
  asgard_order_field_unconfirmed:"На открытой вкладке не удалось однозначно определить поле «Заказ».",
  asgard_search_section_unconfirmed:"Поле «Заказ» видно, но соседние поля не подтверждают раздел поиска заказов.",
  asgard_search_filters_present:"В поиске Asgard уже заполнены поля. Маления их не меняет.",
  asgard_search_control_ambiguous:"В разделе «Заказы» найдено несколько подходящих кнопок поиска.",
  asgard_results_unconfirmed:"Asgard не показал однозначную карточку заказа.",
  asgard_navigation_unconfirmed:"Asgard открыл другую страницу. Проверка не завершена.",
  asgard_order_unconfirmed:"Не удалось подтвердить номер заказа и полный состав корзины в Asgard.",
  tracker_search_form_unconfirmed:"Не распознала форму поиска Трекера. Результат не подтверждён.",
  tracker_results_unconfirmed:"Не удалось подтвердить полноту результатов Трекера.",
  tracker_navigation_unconfirmed:"Трекер открыл другую страницу. Проверка не завершена.",
  tracker_cards_incomplete:"Не удалось проверить детали всех подходящих тикетов.",
  tracker_candidate_limit:"Трекер вернул больше результатов, чем может проверить этот тест.",
  access_required:"Нет доступа к странице. Запрос доступа не отправлялся.",
  login_required:"Нужно войти в рабочую систему в браузере.",
  site_not_allowed:"Разреши расширению доступ к этой вкладке поиска.",
  inventory_lookup_busy:"Предыдущая сверка ещё выполняется. Дождись её завершения.",
  extension_not_connected:"Не вижу Browser Bridge. Проверь, что расширение запущено.",
  unknown_action:"Нужно обновить Browser Bridge до 1.9.5 или новее.",
  browser_timeout:"Не дождалась ответа браузера. Результат не подтверждён.",
  share_search_tabs_first:"Сохрани адреса Asgard и Трекера в Browser Bridge.",
  select_tab:"Выбери точный лист инвентаризации.",
  unverified_date:"Подтверди дату листа в разделе подготовки к опознанию.",
  inventory_year_conflict:"Дата в исходном листе изменилась. Уточни год заново.",
};
const sheetLabels:Record<string,string>={
  name_saved:"Полное название записано в «Наименование».",
  name_already_recorded:"Это название уже есть в «Наименовании». Повторно не записывала.",
  review_note_saved:"В заказе несколько товаров. «Наименование» оставлено пустым, причина записана в «Комментарий».",
  review_already_noted:"Причина уже есть в «Комментарий».",
  name_not_confirmed:"В таблицу ничего не записано: товар не подтверждён.",
  naming_source_changed:"Не удалось подтвердить, что строка и лист не изменились. Запись пропущена.",
  naming_column_unconfirmed:"Не удалось подтвердить точный столбец. Запись пропущена.",
  naming_existing_value:"«Наименование» уже заполнено. Существующее значение не изменено.",
  naming_existing_comment:"«Комментарий» уже заполнен. Существующий текст не изменён.",
  naming_formula_protected:"В целевой ячейке формула. Она не изменена.",
  naming_write_unconfirmed:"Таблица не подтвердила запись. Проверь ячейку перед повтором.",
};
function urls(tabs:SharedTab[],tracker:boolean):SharedTab[]{
  return [...new Map(tabs.filter(tab=>{
    try{
      const url=new URL(tab.url);
      if(url.protocol!=="https:"||url.username||url.password||url.port||url.search||url.hash)return false;
      if(tracker)return ["st.yandex-team.ru","tracker.yandex-team.ru"].includes(url.hostname)&&/^\/(issues|search)\/?$/.test(url.pathname);
      return url.hostname==="asgard.market.yandex-team.ru"&&!/^\/(order|orders)\/[0-9]+\/?$/.test(url.pathname);
    }catch{return false;}
  }).map(tab=>[tab.url,tab])).values()];
}
export function InventoryLookup({tabs,spreadsheetUrl,inventoryYear,disabled,onBusy}:{
  tabs:SharedTab[];spreadsheetUrl:string;inventoryYear:number;disabled:boolean;onBusy:(busy:boolean)=>void
}){
  const [asgard,setAsgard]=useState(""),[tracker,setTracker]=useState("");
  const [pending,setPending]=useState(false),[report,setReport]=useState<Lookup|null>(null);
  const [afterRow,setAfterRow]=useState(0),[error,setError]=useState(""),[writeProduct,setWriteProduct]=useState(false),[writeUnknown,setWriteUnknown]=useState(false);
  const locked=useRef(false);
  const [checkpointKey,setCheckpointKey]=useState<string|null>(null);
  const [checkpointReady,setCheckpointReady]=useState(false);
  const [checkpointIssue,setCheckpointIssue]=useState(false);
  const [saved,setSaved]=useState<InventoryCheckpoint|null>(null);
  const [restored,setRestored]=useState(false);
  const [writeReview,setWriteReview]=useState(false);
  useEffect(()=>{
    let current=true;
    async function restore(){
      try{
        const key=await inventoryCheckpointKey(spreadsheetUrl,inventoryYear);
        if(!current)return;
        if(!key){setCheckpointIssue(true);return;}
        const raw=localStorage.getItem(key);
        const saved=decodeInventoryCheckpoint(raw);
        if(raw&&!saved){setCheckpointIssue(true);return;}
        setCheckpointKey(key);setSaved(saved);setRestored(!!saved&&(saved.year===inventoryYear||needsWriteReview(saved)));
        if(saved){
          setAfterRow(saved.year===inventoryYear?saved.cursor:0);setWriteReview(needsWriteReview(saved));
          // Never restore a write toggle or interpret an old result as a fresh match.
        }
      }catch{if(current)setCheckpointIssue(true);}
      finally{if(current)setCheckpointReady(true);}
    }
    void restore();
    return()=>{current=false;};
  },[spreadsheetUrl,inventoryYear]);
  const aSites=urls(tabs,false),tSites=urls(tabs,true);
  const selectedA=asgard|| (aSites.length===1 ? aSites[0].url : "");
  const selectedT=tracker|| (tSites.length===1 ? tSites[0].url : "");
  const asgardReady=aSites.some(x=>x.url===selectedA),trackerReady=tSites.some(x=>x.url===selectedT);
  const ready=asgardReady&&trackerReady;
  const reset=()=>{setAfterRow(0);setReport(null);setError("");};
  function persist(value:InventoryCheckpoint){
    if(!checkpointKey)return false;
    try{localStorage.setItem(checkpointKey,JSON.stringify(value));setSaved(value);return true;}
    catch{setCheckpointIssue(true);return false;}
  }
  function acknowledgeWrite(){
    if(pending||disabled||!saved||!writeReview)return;
    if(checkpointKey&&activeInventoryChecks.has(checkpointKey)){setError("Предыдущая проверка ещё выполняется. Дождись её завершения.");return;}
    const value:InventoryCheckpoint={v:1,cursor:afterRow,writes:false,year:inventoryYear,phase:"stopped"};
    if(persist(value)){setWriteReview(false);setWriteUnknown(false);setWriteProduct(false);}
  }
  async function check(cursor:number){
    if(locked.current||!ready||disabled||!checkpointReady||writeUnknown||
       writeProduct&&(checkpointIssue||writeReview||!checkpointKey))return;
    if(checkpointKey&&activeInventoryChecks.has(checkpointKey)){
      setError("Предыдущая проверка ещё выполняется. Дождись её завершения.");return;
    }
    locked.current=true;
    // Keep an unresolved write even during a new read-only verification.
    const retainWriteReview=writeReview&&!writeProduct;
    const intent:InventoryCheckpoint={v:1,cursor,writes:writeProduct,year:inventoryYear,phase:"running"};
    if(!retainWriteReview&&!persist(intent)&&writeProduct){locked.current=false;return;}
    if(checkpointKey)activeInventoryChecks.add(checkpointKey);
    setRestored(false);setAfterRow(cursor);setReport(null);setError("");setPending(true);onBusy(true);
    try{
      const result=await invoke<{preview:Lookup}>("preview_inventory_lookup",{
        spreadsheetUrl,searchUrl:selectedA,trackerUrl:selectedT,afterRow:cursor,inventoryYear,writeProduct
      });
      const preview=result.preview;
      setReport(preview);
      const unknown=writeProduct&&(!preview.sheet_write||preview.sheet_write==="naming_write_unconfirmed");
      if(!retainWriteReview){
        const compact=decodeInventoryCheckpoint(JSON.stringify({...intent,phase:unknown?"write_unconfirmed":"result",
          outcome:preview.outcome,row:preview.source_row,trackerChecked:preview.tracker_checked,
          sheetWrite:preview.sheet_write,blockedSource:preview.blocked_source}));
        if(!(compact&&persist(compact))&&writeProduct)setWriteReview(true);
      }
      if(unknown){setWriteReview(true);setWriteUnknown(true);}
    }catch(e){
      const key=Object.keys(labels).find(code=>String(e).includes(code));
      if(!retainWriteReview)persist({...intent,phase:writeProduct?"write_unconfirmed":"stopped",outcome:key});
      if(writeProduct){setWriteReview(true);setWriteUnknown(true);}
      setError(key?labels[key]:writeProduct?"Не получила результат. Проверь ячейку перед повтором.":"Не удалось проверить заказ. Ничего не изменено.");
    }finally{if(checkpointKey)activeInventoryChecks.delete(checkpointKey);locked.current=false;setPending(false);onBusy(false);}
  }
  return <section className="sources-notice inventory-lookup" aria-label="Поиск и сверка товара">
    <div className="inventory-section-heading"><strong>Поиск и сверка товара</strong>
    <small>Один заказ: состав в Asgard и совпадения в Трекере. Тикеты не меняет.</small></div>
    <div className="inventory-source-chips" aria-label="Готовность источников">
      <span data-ready={asgardReady}>Asgard: {asgardReady?"адрес выбран":"нужен адрес"}</span>
      <span data-ready={trackerReady}>Трекер: {trackerReady?"адрес выбран":"нужен адрес"}</span>
    </div>
    {!ready?<p>Один раз сохрани адреса поиска Asgard и Трекера через Browser Bridge: «Поиск и сверка товара» → «Использовать эту вкладку». После этого вкладки можно закрывать.</p>:null}
    <details className="inventory-details" open={!ready||undefined}><summary>Источники поиска</summary><div className="inventory-source-fields">
    <label>Страница поиска Asgard<select disabled={disabled||pending} value={aSites.some(t=>t.url===selectedA)?selectedA:""} onChange={e=>{setAsgard(e.target.value);reset();}}>
      <option value="">Выбери сохранённый адрес</option>{aSites.map(tab=><option key={tab.id} value={tab.url}>{tab.title||"Asgard"} · {new URL(tab.url).pathname}</option>)}
    </select></label>
    <label>Страница поиска Трекера<select disabled={disabled||pending} value={tSites.some(t=>t.url===selectedT)?selectedT:""} onChange={e=>{setTracker(e.target.value);reset();}}>
      <option value="">Выбери сохранённый адрес</option>{tSites.map(tab=><option key={tab.id} value={tab.url}>{tab.title||"Трекер"} · {new URL(tab.url).pathname}</option>)}
    </select></label>
    </div></details>
    <label className="decision-item" style={{display:"flex",alignItems:"center",gap:"0.5rem"}}>
      <input type="checkbox" disabled={disabled||pending||!checkpointReady||(!writeProduct&&(writeReview||checkpointIssue))} checked={writeProduct} onChange={event=>{if(!writeReview)reset();else {setReport(null);setError("");}setRestored(false);setWriteUnknown(false);setWriteProduct(event.target.checked);}}/>
      Записывать результат в выбранный лист
    </label>
    {writeProduct?<p>Заполняю только пустое «Наименование» при подтверждённом товаре. Если товаров несколько и грузоместо не подтверждено, отмечаю причину в пустом «Комментарий».</p>:null}
    {checkpointIssue?<p className="inventory-run-note" role="status">Не удалось сохранить позицию для этого листа. Доступна только сверка без записи; для сохранения выбери точный лист.</p>:null}
    {restored&&saved?<div className="inventory-result" role="status">
      <strong>Сохранённая проверка</strong>
      <p>{(saved.phase==="result"||saved.phase==="stopped")&&saved.year===inventoryYear?(labels[saved.outcome||""]||(saved.phase==="result"?"Результат сохранён.":"Проверка остановилась.")):saved.phase==="running"?"Предыдущая проверка не подтвердила завершение.":"Проверка остановилась."}
      {saved.row&&saved.year===inventoryYear?` Последняя строка: ${saved.row}.`:""} Повторная сверка перечитает лист.</p>
    </div>:null}
    {writeReview?<div className="inventory-result">
      <p>Перед новой записью проверь ячейку прошлого запуска в таблице.{saved?.row?` Строка ${saved.row}.`:""} Можно сверить заказ без записи.</p>
      <button className="secondary" disabled={disabled||pending} onClick={acknowledgeWrite}>Я проверил ячейку</button>
    </div>:null}
    {pending?<div className="inventory-run-note" role="status"><progress aria-label="Сверка заказа выполняется"/> Запрос выполняется. После ответа покажу, что удалось проверить.</div>:null}
    {writeUnknown?<p className="inventory-run-note" role="alert">Сначала проверь ячейку в таблице: результат записи неизвестен. Для повторной сверки без записи сними галочку.</p>:null}
    <div className="google-actions">
      <button className="primary" disabled={!ready||disabled||pending||writeUnknown||!checkpointReady} onClick={()=>void check(afterRow)}>
        {pending?"Сверяю заказ…":restored?"Продолжить сверку без записи":report||error?"Повторить проверку":writeProduct?"Проверить и заполнить строку":"Проверить один заказ"}
      </button>
      {restored&&saved&&!writeReview&&saved.year===inventoryYear&&saved.phase==="result"&&saved.trackerChecked&&saved.row?
        <button className="secondary" disabled={!ready||disabled||pending} onClick={()=>void check(saved.row!)}>Проверить следующий заказ</button>:null}
      {report?.source_row&&report.tracker_checked?<button className="secondary" disabled={disabled||pending||writeUnknown} onClick={()=>void check(report.source_row!)}>Проверить следующий заказ</button>:null}
    </div>
    {error?<p role="alert">{error}</p>:null}
    {report?<div className="inventory-result" role="status" aria-live="polite">
      <strong>{report.tracker_checked?"Сверка завершена":report.outcome==="no_more_direct_orders"?"Заказы закончились":"Сверка не завершена"}</strong>
      <p>{report.source_row?<b>Строка {report.source_row}. </b>:null}{labels[report.outcome]||"Не удалось подтвердить результат."}{report.blocked_source==="tracker"?" Источник: Трекер.":""}</p>
      {report.products?.length?<><b>Товары из Asgard</b><ul>{report.products.map(item=><li key={item.ssku}>{item.title} · SSKU {item.ssku}</li>)}</ul></>:null}
      <p>{report.outcome==="no_more_direct_orders"?"Поиск не запускался.":report.tracker_checked?`Проверено тикетов: ${report.candidates_checked}.`:"Сверка с Трекером не завершена."}{!report.sheet_write?" Ничего не изменено.":""}</p>
      {report.sheet_write?<p>{sheetLabels[report.sheet_write]||"Статус записи не подтверждён."}</p>:null}
      {report.ticket_url?<a href={report.ticket_url} target="_blank" rel="noreferrer">Открыть найденный тикет</a>:null}
    </div>:null}
  </section>;
}
