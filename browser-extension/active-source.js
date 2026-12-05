/* Configure one explicitly selected current tab; never enumerate all tabs. */
(() => {
  const button=document.getElementById('useActiveSource');
  const roleSelect=document.getElementById('activeSourceRole');
  const title=document.getElementById('activeSourceTitle');
  const status=document.getElementById('activeSourceStatus');
  const roles=['inventory','datalens','asgard','product_lookup'];
  const labels={inventory:'Инвентаризация',datalens:'DataLens',asgard:'Asgard'};
  let active=null;
  const show=text=>{status.textContent=text;};
  const clean=url=>MaleniaAutomation.sourceUrl(url);
  function summary(targets){
    return roles.filter(role=>role!=='product_lookup').map(role=>labels[role]+': '+(targets?.[role]?'сохранён ✓':'нужно выбрать')).join('\n');
  }
  chrome.storage.local.get('maleniaTargets').then(data=>show(summary(data?.maleniaTargets)))
    .catch(()=>show('Не удалось прочитать сохранённые источники.'));
  chrome.tabs.query({active:true,lastFocusedWindow:true}).then(tabs=>{
    const tab=tabs[0];clean(tab?.url);active=tab;
    title.textContent=String(tab.title||new URL(tab.url).hostname).slice(0,120);
    const host=new URL(tab.url).hostname;
    roleSelect.value=host==='docs.google.com'&&/^\/spreadsheets\/d\//.test(new URL(tab.url).pathname)?'inventory':host==='datalens.yandex-team.ru'?'datalens':
      host==='asgard.market.yandex-team.ru'?'asgard':
      ['st.yandex-team.ru','tracker.yandex-team.ru'].includes(host)?'product_lookup':'';
    button.disabled=false;
  }).catch(()=>{title.textContent='Открой рабочую HTTPS-вкладку и нажми расширение на ней.';});
  roleSelect.addEventListener('change',()=>{
    if(roleSelect.value==='product_lookup'&&active&&new URL(active.url).hostname==='asgard.market.yandex-team.ru')
      show('Маления выполнит обычный поиск в этой вкладке Asgard, когда ты запустишь сверку.');
  });
  button.addEventListener('click',async()=>{
    if(!active||!roles.includes(roleSelect.value)){show('Выбери назначение этой вкладки.');return;}
    button.disabled=true;
    try{
      const role=roleSelect.value,url=clean(active.url);
      if(role==='product_lookup'){
        const source=new URL(active.url);
        const asgard=source.hostname==='asgard.market.yandex-team.ru'&&!/^\/(order|orders)\/[0-9]+\/?$/.test(source.pathname);
        const tracker=['st.yandex-team.ru','tracker.yandex-team.ru'].includes(source.hostname)&&/^\/(issues|search)\/?$/.test(source.pathname);
        if(source.protocol!=='https:'||source.port||source.username||source.password||source.search||source.hash||!(asgard||tracker)){
          show('Открой пустую страницу поиска Asgard или Трекера, не карточку заказа или тикета.');return;
        }
        const granted=await chrome.permissions.request({origins:[source.origin+'/*']});
        if(!granted){show('Разрешение на чтение сайта не предоставлено.');return;}
        let binding=null;
        if(asgard){
          const current=await chrome.tabs.get(active.id);
          if(current.url!==active.url||current.incognito){show('Вкладка Asgard изменилась. Выбери её заново.');return;}
          const [frame]=await chrome.scripting.executeScript({target:{tabId:active.id,frameIds:[0]},
            func:expected=>location.href===expected&&!document.querySelector('input[type="password"]'),
            args:[active.url]});
          if(!frame?.result||!frame.documentId){show('Не удалось подтвердить открытую страницу Asgard.');return;}
          binding={id:active.id,url:active.url,documentId:frame.documentId,expires:Date.now()+15*60*1000};
        }
        const response=await sendNativeMessage({type:'share_active_tab',request_id:crypto.randomUUID(),tab:sanitizedTab(active)});
        if(!response?.ok)throw Error('share_failed');
        if(binding)await chrome.storage.session.set({maleniaInventoryAsgardTab:binding});
        show(binding?'Asgard подключён: при запуске сверки Маления выполнит обычный поиск прямо в этой вкладке. Разрешение на 15 минут.':
          'Поиск и сверка товара: вкладка передана в Малению.');return;
      }
      // Request within the click handler, before awaiting other operations.
      const allowed=await chrome.permissions.request({origins:[new URL(url).origin+'/*']});
      if(!allowed){show('Доступ не предоставлен. Источник не сохранён.');return;}
      const response=await chrome.runtime.sendMessage({type:'configure_active_source',role,url});
      if(!response?.ok)throw Error('save_failed');
      show(labels[role]+' сохранён.\n'+summary(response.targets));
      try{
        const shared=await sendNativeMessage({type:'share_active_tab',request_id:crypto.randomUUID(),tab:sanitizedTab(active)});
        if(!shared?.ok)throw Error('share_failed');
      }catch{show(labels[role]+' сохранён в расширении. Передача вкладки в приложение не подтверждена — проверь соединение с Маленией.');}
    }catch{show('Не удалось сохранить источник. Проверь соединение с расширением и повтори.');}
    finally{button.disabled=false;}
  });
})();
