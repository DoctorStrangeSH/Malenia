type Evidence = {
  outcome:string; source_row?:number; tracker_checked:boolean; blocked_source?:string; asgard_tab_retained?:boolean;
  candidates_checked?:number; sheet_write?:string; products?:readonly unknown[];
};
type Stage = {label:string; text:string; tone:"ok"|"warn"|"neutral"};

const completedOutcomes=new Set(["exact_match","already_routed","no_exact_match","ambiguous_match"]);
const sheetOnly=new Set(["no_more_direct_orders","select_tab","unverified_date","ambiguous_columns","inventory_year_conflict"]);
const browserStops=new Set(["access_required","site_not_allowed","login_required","extension_not_connected","unknown_action","browser_timeout"]);

export const sheetWriteLabels:Readonly<Record<string,string>>={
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
};
export const lookupComplete=(outcome:string|undefined,trackerChecked:boolean|undefined)=>
  trackerChecked===true&&completedOutcomes.has(outcome||"");

export function needsLookupWriteReview(requested:boolean,receipt:string|undefined){
  return requested&&(!receipt||!Object.prototype.hasOwnProperty.call(sheetWriteLabels,receipt));
}

export function describeLookup(report:Evidence,requestedWrite:boolean){
  const complete=lookupComplete(report.outcome,report.tracker_checked);
  const ended=report.outcome==="no_more_direct_orders";
  const beforeSearch=sheetOnly.has(report.outcome);
  const asgardVerified=complete||Boolean(report.products?.length);
  const trackerStopped=!complete&&(report.blocked_source==="tracker"||report.outcome.startsWith("tracker_")||asgardVerified);
  const asgardStopped=!asgardVerified&&!beforeSearch&&
    (report.blocked_source==="asgard"||report.outcome.startsWith("asgard_")||browserStops.has(report.outcome));
  const nextAction=report.outcome==="asgard_search_fields_required"
    ? (report.asgard_tab_retained===true?"Вкладка оставлена открытой. ":"")+"Asgard не принял введённый номер. Трекер не проверялся, таблица не изменена."
    : report.asgard_tab_retained===true&&asgardStopped
    ? "Вкладка Asgard оставлена открытой. На ней можно увидеть, что показал поиск. Трекер не проверялся."
    : lookupAdvice(report.outcome);
  const attemptedWrite=needsLookupWriteReview(requestedWrite,report.sheet_write);
  const saved=requestedWrite&&["name_saved","review_note_saved"].includes(report.sheet_write||"");
  const receipt=requestedWrite&&report.sheet_write&&!attemptedWrite?sheetWriteLabels[report.sheet_write]:undefined;
  const count=report.candidates_checked;
  const stages:Stage[]=[
    {label:"Asgard",text:asgardVerified?"Состав заказа подтверждён":beforeSearch?"Поиск не запускался":asgardStopped?"Состав не подтверждён":"Нет подтверждения",tone:asgardVerified?"ok":asgardStopped?"warn":"neutral"},
    {label:"Трекер",text:complete
      ?typeof count==="number"&&Number.isInteger(count)&&count>=0?`Проверено тикетов: ${count}`:"Сверка завершена"
      :beforeSearch||asgardStopped&&!trackerStopped?"Поиск не запускался"
      :trackerStopped?"Сверка не подтверждена":"Нет подтверждения",tone:complete?"ok":trackerStopped?"warn":"neutral"},
    {label:"Таблица",text:attemptedWrite?"Запись не подтверждена":!requestedWrite?"Без записи":saved?"Запись подтверждена":"Без изменений",tone:attemptedWrite?"warn":saved?"ok":"neutral"},
  ];
  return {stages,complete,ended,nextAction,receipt};
}

export function lookupAdvice(outcome:string){
  if(outcome==="access_required")return "Если доступ к этой странице не предусмотрен, оставь строку непроверенной. Запрос доступа не отправлялся.";
  if(outcome==="site_not_allowed")return "Проверь разрешение Browser Bridge на чтение сайта. Открывать и передавать вкладку для каждого заказа не нужно.";
  if(outcome==="login_required"||outcome.endsWith("_navigation_unconfirmed"))return "Проверь вход в нужный сервис и адрес поиска. Затем повтори проверку той же строки.";
  if(outcome==="ambiguous_columns")return "Проверь заголовки в исходном листе: нужные столбцы должны определяться однозначно.";
  if(outcome==="asgard_search_filters_present")return "Очисти посторонние фильтры в форме «Заказы». Затем повтори проверку той же строки.";
  if(outcome==="asgard_search_control_disabled"||outcome==="asgard_search_control_unconfirmed"||outcome==="asgard_search_state_changed")return "Сверка остановилась на запуске поиска Asgard. Трекер не проверялся; таблица не изменена.";
  if(outcome.startsWith("asgard_order_field_")||outcome==="asgard_search_form_unconfirmed"||
     outcome==="asgard_search_control_ambiguous"||outcome==="asgard_search_section_unconfirmed"){
    return "В «Источниках поиска» проверь, что выбран раздел Asgard «Заказы». Если адрес верный, форма могла измениться: строка осталась непроверенной.";
  }
  if(outcome==="asgard_order_unconfirmed"||outcome==="asgard_results_unconfirmed")return "Проверь номер и состав в карточке Asgard. Это не означает, что заказа нет.";
  if(outcome==="tracker_candidate_limit"||outcome==="tracker_cards_incomplete")return "Проверь подходящие тикеты вручную. Отсутствие аномалии не подтверждено.";
  if(outcome==="tracker_unconfirmed"||outcome==="tracker_search_form_unconfirmed"||outcome==="tracker_results_unconfirmed")return "Проверь сохранённый адрес поиска Трекера и повтори сверку. Отсутствие аномалии не подтверждено.";
  if(outcome==="ambiguous_match")return "Проверь подходящие тикеты вручную. Маления не выбрала ни один.";
  if(outcome==="browser_timeout"||outcome==="extension_not_connected")return "Проверь, что браузер открыт и Browser Bridge включён. Затем повтори проверку той же строки.";
  if(outcome==="unknown_action"||outcome==="asgard_shared_tab_required"||outcome==="asgard_shared_tab_changed")return "Обнови Browser Bridge до сборки, которая идёт с этой версией Малении.";
  return null;
}
