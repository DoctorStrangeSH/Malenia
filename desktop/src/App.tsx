import {inventoryYearKey,readInventoryYear} from "./inventoryYear";
import {InventoryLookup} from "./InventoryLookup";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {WorkspaceDialog} from "./WorkspaceDialog";
import {KnowledgePage} from "./KnowledgePage";
import {InventaRun, type RunState} from "./inventaRun";
import {SkillsPage} from "./SkillsPage";
import { BrowserSetup } from "./BrowserSetup";
import { ToolCatalog } from "./ToolCatalog";
import { WorkspaceHeading } from "./WorkspaceHeading";
import { Chat } from "./Chat";
import { AiSettings } from "./AiSettings";
import { ServerSettings } from "./ServerSettings";
import { Memories } from "./Memories";
import { OwnModel } from "./OwnModel";
import { KnowledgeVault } from "./KnowledgeVault";
import { Comfort, UpdateBanner, type UpdateInfo } from "./Comfort";
import { History, ProjectDialog } from "./History";
import { Logo } from "./Logo";
import { api, type Conversation, type Project } from "./api";
import { OrderCheckPage } from "./OrderCheckPage";
import { invoke } from "@tauri-apps/api/core";
import { PermissionsPage, type PermissionRequest, type PermissionDecision } from "./PermissionsPage";
import {
  Activity, ArrowLeft, ArrowUpRight, BrainCircuit, Check, CircleHelp,
  Clock3, Cpu, Database, Globe2, ListTodo, Sparkles,
  LoaderCircle, LockKeyhole, MemoryStick, MessageSquare, Play, Plus, Plug,
  RefreshCw, Search, Settings2, ShieldCheck, X
} from "lucide-react";

type Task = { id:string; title:string; description:string; status:"pending"|"cancelled"; created_at:string; };
type EventItem = { id:number; event_type:string; message:string; created_at:string; };
type BrowserTab = { id:string; url:string; title:string; shared_at:string; };
type BrowserAudit = { checked_at:string; total:number; summary:{found:number;in_progress:number;manual_review:number}; read_only:true; source:"browser_tables" };
type BrowserAuditJob = { job_id:string; status:"pending"|"running"|"completed"|"failed"|"expired"; created_at:string; updated_at:string; current_role:"inventory"|"datalens"|"asgard"|null; completed_sources:number; attention_sources:number; failed_role:"inventory"|"datalens"|"asgard"|null };
type Resources = { total_memory_bytes:number; available_memory_bytes:number; used_memory_percent:number; logical_processors:number; cpu_usage_percent:number; mode:"normal"|"economy"|"emergency"; recommended_parallel_jobs:number; };
type Dashboard = { running:boolean; resources:Resources; tasks:Task[]; events:EventItem[]; browser_tabs:BrowserTab[]; browser_audit:BrowserAudit|null; browser_audit_job:BrowserAuditJob|null; permissions:PermissionRequest[]; };
type Page = "overview"|"tasks"|"browser"|"sources"|"tools"|"connections"|"orders"|"ai"|"settings"|"permissions"|"knowledge"|"skills"|"memory"|"models"|"server"|"ownmodel"|"vault";

const bytes=(n:number)=>n ? (n/1024/1024/1024).toFixed(1)+" ГБ" : "—";
const time=(v:string)=>{try{return new Intl.DateTimeFormat("ru-RU",{hour:"2-digit",minute:"2-digit"}).format(new Date(v));}catch{return v;}};

export default function App(){
  const [runState,setRunState]=useState<RunState>({phase:"idle",processed:0,total:0,source:"",message:"Выбери лист и начни разбор."});
  const [inventaRun]=useState(()=>new InventaRun(invoke,setRunState));
  useEffect(()=>()=>inventaRun.dispose(),[inventaRun]);
  const [page,setPage]=useState<Page>("ai");
  const [conversationId,setConversationId]=useState<string|null>(null);
  const [autoStart,setAutoStart]=useState(0);
  const [conversations,setConversations]=useState<Conversation[]>([]);
  const [instruction,setInstruction]=useState<{title:string;instructions:string}|null>(null);
  const [selectedSheet,setSelectedSheet]=useState("");
  const [showHelp,setShowHelp]=useState(false);
  const [data,setData]=useState<Dashboard|null>(null);
  const [busy,setBusy]=useState(false);
  const permissionDecisionBusy=useRef(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  // Short confirmations disappear by themselves instead of hanging over every page.
  useEffect(()=>{if(!notice)return;const id=window.setTimeout(()=>setNotice(""),4000);return()=>window.clearTimeout(id);},[notice]);
  const [title,setTitle]=useState("");
  const [description,setDescription]=useState("");
  const [filter,setFilter]=useState("");
  const [composer,setComposer]=useState(false);
  const connected=!!data?.running;
  const [update,setUpdate]=useState<UpdateInfo|null>(null);
  const [projects,setProjects]=useState<Project[]>([]);
  const [activeProject,setActiveProject]=useState<string|null>(null);
  const [editingProject,setEditingProject]=useState<Project|null|undefined>(undefined);
  const loadProjects=useCallback(async()=>{try{setProjects((await api<{projects:Project[]}>("GET","/v1/assistant/projects"))?.projects??[]);}catch{/* agent starting */}},[]);
  const [autoPrompt,setAutoPrompt]=useState<{id:number;text:string}|null>(null);
  const launchingWorkChat=useRef(false);
  const [workLaunchError,setWorkLaunchError]=useState("");
  /** Only send a work prompt with loaded instructions and a bounded project. */
  const askMalenia=useCallback(async(text:string)=>{
    if(launchingWorkChat.current)return;
    launchingWorkChat.current=true;
    setWorkLaunchError("");
    try{
      const kb=await api<{documents:number}>("GET","/v1/assistant/kb");
      if(!kb||!Number.isInteger(kb.documents)||kb.documents<0)throw Error("knowledge_unavailable");
      if(kb.documents===0){
        setPage("vault");setNotice("Сначала подключите и синхронизируйте базу знаний. Рабочая задача не отправлена.");launchingWorkChat.current=false;return;
      }
    }catch{
      setWorkLaunchError("Не удалось проверить базу знаний. Проверь подключение локального агента. Рабочая задача не отправлена.");
      launchingWorkChat.current=false;return;
    }
    try{
      const scope="05-Операционные-инструкции";
      const result=await api<{projects:Project[]}>("GET","/v1/assistant/projects");
      if(!Array.isArray(result?.projects))throw Error("project_unavailable");
      const matching=result.projects.filter(p=>p.name==="Инвентаризация");
      if(matching.length>1)throw Error("project_ambiguous");
      const project=matching[0]??(await api<{project:Project}>("POST","/v1/assistant/projects",{name:"Инвентаризация",
        instructions:"Работа с листами инвентаризации: статусы и наименования. Опирайся на рабочие инструкции, показывай подтверждённые результаты, а изменения готовь на проверку.",
        kb_scope:scope}))?.project;
      if(!project?.id||project.kb_scope?.replace(/\/+$/,"")!==scope)throw Error("project_scope_unconfirmed");
      void loadProjects();
      setActiveProject(project.id);setConversationId(null);setPage("ai");setAutoPrompt({id:Date.now(),text});
    }catch{
      setWorkLaunchError("Не удалось подтвердить проект «Инвентаризация» и его папку инструкций. Рабочая задача не отправлена.");
    }finally{launchingWorkChat.current=false;}
  },[loadProjects]);
  // Check for a new version shortly after start (quietly, no errors shown).
  useEffect(()=>{const id=window.setTimeout(()=>{invoke<UpdateInfo>("check_update").then(info=>{if(info?.available)setUpdate(info);}).catch(()=>undefined);},8000);return()=>window.clearTimeout(id);},[]);
  // The quick window asks to continue a conversation here.
  useEffect(()=>{const onStorage=(event:StorageEvent)=>{if(event.key==="malenia:open-conversation"&&event.newValue){setConversationId(event.newValue.split("|")[0]||null);setPage("ai");void loadConversationsRef.current?.();}};window.addEventListener("storage",onStorage);return()=>window.removeEventListener("storage",onStorage);},[]);
  // Ctrl+N — new chat, like in ChatGPT.
  useEffect(()=>{const onKey=(event:KeyboardEvent)=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==="n"){event.preventDefault();setConversationId(null);setPage("ai");}};window.addEventListener("keydown",onKey);return()=>window.removeEventListener("keydown",onKey);},[]);
  // Tell the user when a long inventory check ends while they are in another program.
  const lastPhase=useRef(runState.phase);
  useEffect(()=>{if(lastPhase.current!==runState.phase){if(runState.phase==="completed")void invoke("notify",{title:"Инвентаризация завершена",body:runState.message}).catch(()=>undefined);if(runState.phase==="error")void invoke("notify",{title:"Инвентаризация остановилась",body:runState.message}).catch(()=>undefined);lastPhase.current=runState.phase;}},[runState]);
  const loadConversations=useCallback(async()=>{try{setConversations((await api<{conversations:Conversation[]}>("GET","/v1/assistant/conversations")).conversations);}catch{/* agent starting */}},[]);
  useEffect(()=>{if(connected){void loadConversations();void loadProjects();}},[connected,loadConversations,loadProjects]);
  const loadConversationsRef=useRef(loadConversations);loadConversationsRef.current=loadConversations;

  const dashboardRead=useRef<Promise<void>|null>(null);
  const dashboardFollowUp=useRef<Promise<void>|null>(null);
  const readDashboard=useCallback(async()=>{
    try{const result=await invoke<Dashboard>("get_dashboard");setData(result);setError("");}
    catch(reason){setData(null);setError(String(reason)==="Агент не запущен"?"":String(reason));}
  },[]);
  const refresh=useCallback((fresh=true):Promise<void>=>{
    const active=dashboardRead.current;
    if(active){
      if(!fresh)return active;
      // Explicit actions need a snapshot started after the action, not the
      // older background request. Coalesce multiple pending requests.
      if(!dashboardFollowUp.current){
        dashboardFollowUp.current=active.then(()=>{
          dashboardFollowUp.current=null;
          return refresh();
        });
      }
      return dashboardFollowUp.current;
    }
    const running=readDashboard().finally(()=>{dashboardRead.current=null;});
    dashboardRead.current=running;
    return running;
  },[readDashboard]);
  useEffect(()=>{
    let timer:number|undefined;
    const sync=()=>{
      window.clearInterval(timer);
      if(document.hidden)return;
      void refresh(false);
      timer=window.setInterval(()=>{if(!document.hidden)void refresh(false);},3000);
    };
    sync();
    document.addEventListener("visibilitychange",sync);
    return()=>{window.clearInterval(timer);document.removeEventListener("visibilitychange",sync);};
  },[refresh]);

  const runAgent=async()=>{setBusy(true);setError("");try{const message=await invoke<string>("start_agent");setNotice(message);await refresh();}catch(e){setError(String(e));}finally{setBusy(false);}};
  const stopAgent=async()=>{setBusy(true);try{setNotice(await invoke<string>("stop_agent"));await refresh();}catch(e){setError(String(e));}finally{setBusy(false);}};
  const addTask=async()=>{if(!title.trim())return;setBusy(true);try{await invoke("create_task",{title:title.trim(),description});setTitle("");setDescription("");setComposer(false);setNotice("План сохранён");await refresh();}catch(e){setError(String(e));}finally{setBusy(false);}};
  const cancelTask=async(id:string)=>{try{await invoke("cancel_task",{taskId:id});setNotice("План убран из списка");await refresh();}catch(e){setError(String(e));}};
  const decidePermission=async(request:PermissionRequest,decision:PermissionDecision)=>{
    if(permissionDecisionBusy.current)return;
    permissionDecisionBusy.current=true;
    setBusy(true);setError("");let failure="";
    try{await invoke("decide_permission",{permissionId:request.id,binding:request.binding,decision});setNotice("Решение сохранено. Браузерные действия пока не подключены.");}
    catch(e){failure=String(e);}
    finally{await refresh();if(failure)setError(failure);permissionDecisionBusy.current=false;setBusy(false);}
  };
  const tasks=useMemo(()=>{const all=data?.tasks??[];return filter?all.filter(t=>t.title.toLowerCase().includes(filter.toLowerCase())):all;},[data,filter]);
  const mode=data?.resources.mode;
  const modeLabel=mode==="normal"?"Обычный":mode==="economy"?"Экономия":mode==="emergency"?"Защита":"—";

  const settingsPages:Page[]=["settings","models","server","connections","permissions","browser","overview","tasks"];
  const memoryPages:Page[]=["memory","vault","knowledge","skills","ownmodel"];
  const pendingPermissions=data?.permissions.filter(p=>p.status==="pending").length;
  const openChat=(id:string|null)=>{setConversationId(id);setPage("ai");};
  const removeConversation=async(id:string)=>{if(!window.confirm("Удалить этот диалог?"))return;try{await api("DELETE",`/v1/assistant/conversations/${id}`);if(conversationId===id)setConversationId(null);await loadConversations();}catch(e){setError(String(e));}};

  const phase=runState.phase;
  const activeWork=phase==="waiting"||phase==="running"||phase==="pausing"||phase==="paused"
    ?{phase,processed:runState.processed,total:runState.total}:undefined;
  return <div className="shell">
    <aside className="sidebar">
      <div className="brand"><Logo size={30}/><b>Маления</b></div>
      <button className="new-chat" onClick={()=>openChat(null)}><Plus size={16}/>Новый чат</button>
      <nav aria-label="Основные разделы">
        <Nav icon={<MessageSquare/>} label="Чат" active={page==="ai"} onClick={()=>setPage("ai")}/>
        <Nav icon={<Database/>} label="Инструменты" active={["tools","sources","orders"].includes(page)} onClick={()=>setPage("tools")}/>
        <Nav icon={<BrainCircuit/>} label="Память" active={memoryPages.includes(page)} onClick={()=>setPage("memory")}/>
        <Nav icon={<Settings2/>} label="Настройки" active={settingsPages.includes(page)} count={pendingPermissions} onClick={()=>setPage(pendingPermissions?"permissions":"models")}/>
      </nav>
      {activeWork&&page!=="ai"?<button className="run-shortcut" onClick={()=>setPage("sources")}><Activity size={17}/><span><b>{runState.phase==="paused"?"Проверка на паузе":"Проверка инвентаризации"}</b><small>{runState.processed} из {runState.total||"…"} обработано</small></span></button>:null}
      <History conversations={conversations} projects={projects} activeProject={activeProject} onProject={id=>{setActiveProject(id);setConversationId(null);setPage("ai");}}
        onEditProject={p=>setEditingProject(p)} current={page==="ai"?conversationId:null} onOpen={openChat} onRemove={id=>void removeConversation(id)} onChanged={()=>{void loadConversations();void loadProjects();}}/>
      <div className="side-foot">
        <span className={"dot"+(connected?" on":"")}/>{connected?"Агент подключён":"Агент не подключён"}
        <button className="icon-btn tiny" title="С чего начать?" aria-label="Открыть справку" onClick={()=>setShowHelp(true)}><CircleHelp size={15}/></button>
        <span className="side-version">0.16.2</span>
      </div>
    </aside>

    <main className={"main"+(page==="ai"?" main-chat":"")}>
      <div className={page==="ai"?"content content-chat":"content workspace-content"}>
        {update?<UpdateBanner info={update} onClose={()=>setUpdate(null)}/>:null}
        {!connected&&<div className="connection-banner"><div><b>Маления готова к запуску</b><p>Нажмите «Запустить Малению», чтобы открыть чат и инструменты.</p></div><button className="primary" onClick={()=>void runAgent()} disabled={busy}>{busy?<LoaderCircle className="spin" size={16}/>:<Play size={16}/>}Запустить Малению</button></div>}
        {memoryPages.includes(page)?<><WorkspaceHeading title="Память" icon={<BrainCircuit size={23}/>} description="Личные предпочтения, рабочие инструкции и материалы, к которым Маления может обратиться."/><nav className="section-tabs" aria-label="Знания и навыки"><button aria-current={page==="memory"?"page":undefined} onClick={()=>setPage("memory")}>О вас</button><button aria-current={page==="vault"?"page":undefined} onClick={()=>setPage("vault")}>База знаний</button><button aria-current={page==="knowledge"?"page":undefined} onClick={()=>setPage("knowledge")}>Документы</button><button aria-current={page==="skills"?"page":undefined} onClick={()=>setPage("skills")}>Инструкции</button><button aria-current={page==="ownmodel"?"page":undefined} onClick={()=>setPage("ownmodel")}>Своя модель</button></nav></>:null}
        {settingsPages.includes(page)?<><WorkspaceHeading title="Настройки" icon={<Settings2 size={23}/>} description="Модели, подключения и разрешения. Всё, чем можно управлять отдельно от диалога."/><nav className="section-tabs" aria-label="Разделы настроек"><button aria-current={page==="models"?"page":undefined} onClick={()=>setPage("models")}>Модели ИИ</button><button aria-current={page==="server"?"page":undefined} onClick={()=>setPage("server")}>Сервер</button><button aria-current={page==="connections"?"page":undefined} onClick={()=>setPage("connections")}>Подключения</button><button aria-current={page==="permissions"?"page":undefined} onClick={()=>setPage("permissions")}>Разрешения{pendingPermissions?` (${pendingPermissions})`:""}</button><button aria-current={["settings","browser","overview","tasks"].includes(page)?"page":undefined} onClick={()=>setPage("settings")}>Система</button></nav></>:null}
        {["sources","orders"].includes(page)?<button className="tool-back" onClick={()=>setPage("tools")}><ArrowLeft size={15} aria-hidden="true"/>Все инструменты</button>:null}
        {page==="tools"?<ToolCatalog onOpen={setPage}/>:null}
        {error&&<div className="alert error"><X size={15}/>{error}<button onClick={()=>setError("")}><X size={14}/></button></div>}
        {page==="sources"&&workLaunchError?<div className="alert error" role="alert"><X size={15}/>{workLaunchError}<button aria-label="Скрыть ошибку" onClick={()=>setWorkLaunchError("")}><X size={14}/></button></div>:null}
        {notice&&<div className="toast" role="status"><Check size={15}/>{notice}<button aria-label="Скрыть" onClick={()=>setNotice("")}><X size={14}/></button></div>}

        {page==="overview"&&<>
          <section className="metrics">
            <Metric icon={<MemoryStick/>} label="Оперативная память" value={data?data.resources.used_memory_percent.toFixed(1)+"%":"—"} detail={data?bytes(data.resources.available_memory_bytes)+" свободно из "+bytes(data.resources.total_memory_bytes):"Данные пока недоступны"} tone={mode==="emergency"?"red":mode==="economy"?"amber":"green"} progress={data?.resources.used_memory_percent}/>
            <Metric icon={<Cpu/>} label="Загрузка процессора" value={data?data.resources.cpu_usage_percent.toFixed(1)+"%":"—"} detail={data?data.resources.logical_processors+" логических процессоров":"Данные пока недоступны"} tone="violet" progress={data?.resources.cpu_usage_percent}/>
            <Metric icon={<ListTodo/>} label="Сохранённые планы" value={String(data?.tasks.filter(t=>t.status==="pending").length??0)} detail="Сохранены, но ещё не выполняются автоматически" tone="blue"/>
            <Metric icon={<Activity/>} label="Режим ресурсов" value={modeLabel} detail={data?"Параллельность: "+data.resources.recommended_parallel_jobs:"Данные пока недоступны"} tone={mode==="emergency"?"red":mode==="economy"?"amber":"green"}/>
          </section>
          <section className="lower">
            <div className="panel"><div className="panel-head"><div><h3>Последние планы</h3><p>Локальная очередь Malenia</p></div><button className="link-btn" onClick={()=>setPage("tasks")}>Все планы <ArrowUpRight size={14}/></button></div><TaskList tasks={(data?.tasks??[]).slice(0,5)} onCancel={cancelTask}/></div>
            <div className="panel"><div className="panel-head"><div><h3>Активность</h3><p>Последние события агента</p></div></div>{data?.events.length?<div className="events">{data.events.slice(0,6).map(e=><div className="event" key={e.id}><span><Check size={12}/></span><div><b>{e.message}</b><small>{time(e.created_at)}</small></div></div>)}</div>:<Empty title="Нет событий" text="Здесь появится история действий."/>}</div>
          </section>
        </>}

        {page==="tasks"&&<section className="page"><div className="page-head"><div><h2>Сохранённые планы</h2><p>Сохраняйте планы и полезные ответы, чтобы вернуться к ним позже.</p></div><button className="primary" onClick={()=>setComposer(true)} disabled={!connected}><Plus size={15}/>Новый план</button></div><div className="toolbar"><div className="search"><Search size={15}/><input value={filter} onChange={e=>setFilter(e.target.value)} placeholder="Поиск по планам..."/></div><small>{tasks.length} записей</small></div><div className="panel"><TaskList tasks={tasks} onCancel={cancelTask}/></div><div className="note"><CircleHelp size={15}/>Сейчас задания сохраняются локально в SQLite, но не запускаются автоматически. Выполнение будет подключено отдельным этапом.</div></section>}

        {page==="permissions"&&<PermissionsPage requests={data?.permissions??[]} connected={connected} busy={busy} onDecide={decidePermission}/>}
        {page==="browser"&&<BrowserPage tabs={data?.browser_tabs??[]} audit={data?.browser_audit??null} job={data?.browser_audit_job??null} connected={connected} onRequested={()=>void refresh()} onOpenSources={()=>setPage("sources")}/>}
        {(page==="sources"||page==="connections")&&<SourcesPage onAskMalenia={text=>void askMalenia(text)} autoStart={page==="sources"?autoStart:0} onAutoStarted={started=>{setAutoStart(0);if(!started)setNotice("Маления открыла инвентаризацию. Выберите лист и нажмите «Начать проверку» — запустить автоматически не удалось.");}} mode={page==="sources"?"work":"connections"} selectedSheet={selectedSheet} onSelectSheet={setSelectedSheet} onOpenConnections={()=>setPage("connections")} tabs={data?.browser_tabs??[]} connected={connected} runState={runState} runner={inventaRun}/>} 
        {page==="orders"&&<OrderCheckPage connected={connected}/>}
        {page==="memory"&&<Memories connected={connected}/>}
        {page==="vault"&&<KnowledgeVault connected={connected}/>}
        {page==="ownmodel"&&<OwnModel connected={connected} onOpenModels={()=>setPage("models")}/>}
        {page==="models"&&<AiSettings connected={connected} onOpenOwnModel={()=>setPage("ownmodel")}/>}
        {page==="server"&&<ServerSettings connected={connected} onOpenModels={()=>setPage("models")}/>}
        {page==="knowledge"&&<KnowledgePage connected={connected}/>}
        {page==="skills"&&<SkillsPage connected={connected} onApply={item=>{setInstruction(item);setPage("ai");}}/>}
        <div hidden={page!=="ai"} className="chat-host"><Chat visible={page==="ai"} work={activeWork} onOpenInventory={()=>setPage("sources")} autoPrompt={autoPrompt} project={projects.find(p=>p.id===activeProject)??null} connected={connected} conversationId={conversationId} onConversation={setConversationId} onChanged={()=>void loadConversations()} instruction={instruction} onClearInstruction={()=>setInstruction(null)} onOpenSettings={()=>setPage("models")} onOpenTools={()=>setPage("tools")} onUiAction={action=>{if(action.result?.ui==="open_inventory"){setPage("sources");if(action.result.start)setAutoStart(Date.now());}}}/></div>
        {page==="settings"&&<section className="page"><Comfort onUpdate={setUpdate}/><details className="advanced-tools system-details"><summary>Дополнительные инструменты</summary><div className="settings-links"><button className="secondary" onClick={()=>setPage("browser")}><Globe2 size={16}/>Диагностика расширения</button><button className="secondary" onClick={()=>setPage("tasks")}>Сохранённые планы</button><button className="secondary" onClick={()=>setPage("overview")}>Состояние системы</button></div></details><div className="settings-grid"><Setting icon={<Database/>} title="Локальный агент" text="Ядро Малении на этом компьютере: хранит диалоги, память и подключения. Модели настраиваются во вкладке «Модели ИИ»." value={connected?"Запущен":"Остановлен"} action={connected?<button className="secondary" onClick={()=>{if(window.confirm("Перезапустить Малению? Это займёт несколько секунд."))void (async()=>{await stopAgent();await runAgent();})();}} disabled={busy}><RefreshCw size={14}/> Перезапустить</button>:<button className="primary" onClick={runAgent} disabled={busy}><Play size={14}/> Запустить</button>}/><Setting icon={<ShieldCheck/>} title="Приватность" text="Диалоги, память и ключи хранятся на этом компьютере. В режиме «Приватно» запросы не уходят в облако. Важные изменения в рабочих системах требуют подтверждения." value="Локально"/><Setting icon={<Globe2/>} title="Рабочая среда" text="Подключите Google и передайте рабочие страницы через расширение во вкладке «Подключения»." value="Browser Bridge"/></div></section>}
      </div>
    </main>

    {editingProject!==undefined?<ProjectDialog project={editingProject} onClose={()=>setEditingProject(undefined)} onSaved={p=>{setEditingProject(undefined);setActiveProject(p.id);setConversationId(null);setPage("ai");void loadProjects();}} onDeleted={id=>{setEditingProject(undefined);if(activeProject===id)setActiveProject(null);void loadProjects();void loadConversations();}}/>:null}
    {showHelp&&<div className="backdrop" onClick={()=>setShowHelp(false)}><section className="modal quick-help" role="dialog" aria-modal="true" aria-labelledby="help-title" onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==="Escape")setShowHelp(false);if(e.key==="Tab"){const buttons=e.currentTarget.querySelectorAll<HTMLButtonElement>("button");const first=buttons[0],last=buttons[buttons.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}}}><div className="modal-head"><div><div className="eyebrow">ПЕРВЫЕ ШАГИ</div><h2 id="help-title">Освоимся в Малении</h2></div><button autoFocus className="icon-btn" aria-label="Закрыть справку" onClick={()=>setShowHelp(false)}><X size={18}/></button></div><ol className="help-steps"><li><b>Расскажите ассистенту о задаче</b><p>Маления помогает с любыми задачами: тексты, планы, расчёты, поиск в интернете. Для умных ответов подключите бесплатную облачную модель в «Настройки → Модели ИИ».</p></li><li><b>Выберите подходящий инструмент</b><p>В разделе «Инструменты» собраны рабочие действия. Для инвентаризации выберите лист и запустите проверку.</p></li><li><b>Подключите нужные источники</b><p>Каждый инструмент подскажет, какой доступ ему нужен. Маления учится на ваших оценках 👍/👎 и запоминает важное о вас — всё это видно в разделе «Память».</p></li></ol><button className="primary" onClick={()=>{setShowHelp(false);setPage("tools");}}>Посмотреть инструменты <ArrowUpRight size={16}/></button></section></div>}
    {composer&&<div className="backdrop" onClick={()=>setComposer(false)}><div className="modal" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><div className="eyebrow">НОВЫЙ ПЛАН</div><h2>Что хотите сохранить?</h2></div><button className="icon-btn" onClick={()=>setComposer(false)}><X size={17}/></button></div><label>Название плана<input autoFocus maxLength={200} value={title} onChange={e=>setTitle(e.target.value)} placeholder="Например: проверить новые заказы"/></label><label>Описание <small>необязательно</small><textarea rows={4} maxLength={2000} value={description} onChange={e=>setDescription(e.target.value)} placeholder="Дополнительные детали..."/></label><div className="modal-foot"><span><LockKeyhole size={12}/>Сохранится локально</span><button className="primary" disabled={!connected||!title.trim()||busy} onClick={addTask}>{busy?<LoaderCircle className="spin" size={15}/>:<Plus size={15}/>}Сохранить план</button></div><p className="hint">Пока задача только сохраняется в очереди — автоматическое выполнение ещё не подключено.</p></div></div>}
  </div>;
}

function Nav({icon,label,active,count,onClick}:{icon:ReactNode;label:string;active:boolean;count?:number;onClick:()=>void}){return <button className={"nav-item "+(active?"active":"")} aria-current={active?"page":undefined} onClick={onClick}><span>{icon}</span>{label}{!!count&&<em>{count}</em>}</button>;}
function Metric({icon,label,value,detail,tone,progress}:{icon:ReactNode;label:string;value:string;detail:string;tone:string;progress?:number}){return <div className="metric"><div className={"metric-icon "+tone}>{icon}</div><small>{label}</small><strong>{value}</strong><p>{detail}</p>{progress!==undefined&&<div className="progress"><i className={tone} style={{width:Math.max(0,Math.min(progress,100))+"%"}}/></div>}</div>;}
function TaskList({tasks,onCancel}:{tasks:Task[];onCancel:(id:string)=>void}){if(!tasks.length)return <Empty title="Планов пока нет" text="Сохраните план здесь или из ответа ассистента."/>;return <div className="task-list">{tasks.map(t=><div className="task-row" key={t.id}><span className={"task-state "+t.status}>{t.status==="pending"?<Clock3 size={14}/>:<X size={14}/>}</span><div className="task-copy"><b>{t.title}</b><small>{t.description||"Без дополнительного описания"} · {time(t.created_at)}</small></div><span className={"task-badge "+t.status}>{t.status==="pending"?"Сохранён":"Убран"}</span>{t.status==="pending"&&<button className="icon-btn tiny" title="Убрать из планов" onClick={()=>onCancel(t.id)}><X size={14}/></button>}</div>)}</div>;}
function Empty({title,text}:{title:string;text:string}){return <div className="empty"><div><ListTodo size={18}/></div><b>{title}</b><p>{text}</p></div>;}
function BrowserPage({tabs,audit,job,connected,onRequested,onOpenSources}:{tabs:BrowserTab[];audit:BrowserAudit|null;job:BrowserAuditJob|null;connected:boolean;onRequested:()=>void;onOpenSources:()=>void}){
  const [sending,setSending]=useState(false);
  const [requestError,setRequestError]=useState("");
  const [removingTab,setRemovingTab]=useState<string|null>(null);
  const removeTab=async(tab:BrowserTab)=>{
    if(!connected || removingTab || !window.confirm(`Убрать «${tab.title}» из списка Малении? Вкладка в браузере останется открытой.`))return;
    setRemovingTab(tab.id);setRequestError("");
    try{
      await invoke("remove_shared_browser_tab",{tabId:tab.id});
      onRequested();
    }catch(error){setRequestError(`Не удалось убрать вкладку из Малении: ${String(error)}`);}
    finally{setRemovingTab(null);}
  };
  const requestAudit=async()=>{
    if(sending || !connected || job?.status==="pending" || job?.status==="running")return;
    setSending(true);setRequestError("");
    try{
      await invoke("request_browser_audit");
      onRequested();
    }catch(error){
      setRequestError(String(error).includes("browser_audit_already_active")?
        "Проверка уже ожидает выполнения.":
        "Не удалось добавить проверку. Проверьте подключение локального агента.");
    }finally{setSending(false);}
  };
  const statusLabel=job?.status==="pending"?"Ожидает Browser Bridge (проверка команд примерно раз в минуту)":
    job?.status==="running"?"Выполняется в браузере":
    job?.status==="completed"?"Последняя задача завершена":
    job?.status==="failed"?"Проверка завершилась с ошибкой":
    job?.status==="expired"?"Расширение не ответило вовремя":"Задачи пока нет";
  return <section className="page">
    <div className="page-head"><div><div className="eyebrow">BROWSER BRIDGE · PREVIEW</div><h1>Браузер</h1><p>Browser Bridge: ручная передача любых HTTPS-вкладок. Автоматическая сверка инвентаризации пока использует три специализированные роли: Инвентаризация, DataLens и Asgard.</p></div><span className="browser-state"><i className={connected?"":"idle"}/>{connected?"Агент подключён":"Сначала запустите агента"}</span></div>
    <div className="panel inventa-workbench"><h2>Разбор всего листа</h2><p>Откройте «Инструменты» → «Инвентаризация» и выберите лист. Там доступны запуск и пауза, общий прогресс и результаты.</p><button className="primary" onClick={onOpenSources}>Открыть инвентаризацию</button></div>
    <details><summary>Доступ к сайтам и ограничения</summary>    <div className="browser-safety"><div><ShieldCheck size={19}/></div><section><b>Приватность по умолчанию</b><p>Расширение не читает cookies, пароли и историю браузера. Для разрешённого поиска оно может вводить грузоместо только в строго распознанное поле. Отдельная команда может считать ограниченный видимый текст страницы, а автоматический обход — последовательно прочитать три явно разрешённых домена. Тексты не сохраняются. Диагностика показывает состояние расширения и источников. Рабочий разбор и запись результатов запускаются в инструменте «Инвентаризация».</p></section></div></details>
    <details><summary>Диагностика источников</summary>
    <div className="panel browser-panel" data-testid="browser-audit-runner">
      <div className="panel-head"><div><h3>Проверить заказы автоматически</h3><p>Только чтение. Расширение использует ранее настроенные сайты и разрешения.</p></div>
        <button className="primary" disabled={!connected||sending||job?.status==="pending"||job?.status==="running"} onClick={()=>void requestAudit()}>
          <Play size={15}/>{sending?"Отправляем…":"Запустить проверку"}</button>
      </div>
      <p role="status">{statusLabel}</p>
      <p>Настройка в Яндекс Браузере: открой расширение Browser Bridge 1.6.31 или новее → «Найти открытые вкладки» → выбери инвентаризацию, DataLens «Заказы» и Asgard «Обратный поток» → «Передать выбранные вкладки и разрешить чтение». Для проверки всей инвентаризации открой «Инструменты» → «Инвентаризация» → выбери лист → «Начать проверку».</p>
      {job?.status==="running" || job?.status==="completed" || job?.status==="failed" ?
        <div className="batch-summary" data-testid="browser-audit-progress">
          <span>Обработано источников: <b>{job.completed_sources}/3</b></span>
          <span>Требуют внимания: <b>{job.attention_sources}</b></span>
          {job.current_role?<span>Последний этап: <b>{{inventory:"Инвентаризация",datalens:"DataLens",asgard:"Asgard"}[job.current_role]}</b></span>:null}
          {job.failed_role?<span>Ошибка при чтении: <b>{{inventory:"Инвентаризация",datalens:"DataLens",asgard:"Asgard"}[job.failed_role]}</b></span>:null}
        </div>:null}
      {requestError?<p className="alert error" role="alert">{requestError}</p>:null}
      <p className="note">Для выполнения требуется запущенный браузер с установленным Browser Bridge, предварительно настроенными тремя HTTPS-страницами и разрешённым доступом. При отсутствии расширения команда истечёт; повторный запуск возможен вручную.</p>
    </div>
    </details>
    <div className="panel browser-panel" data-testid="browser-audit-summary">
      <div className="panel-head"><div><h3>Последняя автоматическая сверка</h3><p>Только итоговые числа · без грузомест и содержимого сайтов</p></div></div>
      {audit ? <div className="batch-summary" role="status">
        <span>Найдено: <b>{audit.summary.found}</b></span>
        <span>В работе: <b>{audit.summary.in_progress}</b></span>
        <span>Ручная проверка: <b>{audit.summary.manual_review}</b></span>
        <span>Обработано: <b>{audit.total}</b></span>
        <small>Последний результат: {new Date(audit.checked_at).toLocaleString("ru-RU")} · только предложения, не изменения статусов</small>
      </div> : <p className="note">Пока нет завершённой сверки. Передача вкладки сама по себе не запускает проверку заказа. Для неё нужны три специализированных источника и подтверждённые результаты чтения.</p>}
    </div>
    <div className="panel browser-panel"><div className="panel-head"><div><h3>Вкладки, которыми вы поделились</h3><p>Последние 20 вкладок, которыми ты поделился. Это не ограничение количества вкладок или сайтов.</p></div><span className="live">{tabs.length} SHARED</span></div>
      {tabs.length?<div className="browser-tab-list">{tabs.map(tab=><article className="browser-tab" key={tab.id}><span className="browser-tab-icon"><Globe2 size={16}/></span><div className="browser-tab-copy"><b>{tab.title}</b><a href={tab.url} target="_blank" rel="noreferrer">{tab.url}</a><small>Передано вручную · {time(tab.shared_at)}</small></div><button className="browser-tab-remove" type="button" title="Убрать запись из Малении, не закрывая вкладку браузера" disabled={!connected||!!removingTab} onClick={()=>void removeTab(tab)}>{removingTab===tab.id?"Убираем…":"Убрать из Малении"}</button></article>)}</div>:<Empty title="Пока нет переданных вкладок" text="Установите Malenia Browser Bridge, затем откройте нужную страницу и нажмите кнопку расширения «Поделиться вкладкой»."/>}
    </div>
    <div className="note"><CircleHelp size={15}/>Native Messaging работает только после регистрации расширения и хоста. Поддержка проверяется на установленной версии Яндекс Браузера; автоматический доступ к вкладкам не включён.</div>
  </section>;
}

type GoogleSheetsStatus = {connected:boolean;status:string;error:string|null;client_id?:string};

function SourcesPage({mode,selectedSheet,onSelectSheet,onOpenConnections,tabs,connected,runState,runner,autoStart=0,onAutoStarted,onAskMalenia}:{onAskMalenia?:(text:string)=>void;autoStart?:number;onAutoStarted?:(started:boolean)=>void;mode:"work"|"connections";selectedSheet:string;onSelectSheet:(url:string)=>void;onOpenConnections:()=>void;tabs:BrowserTab[];connected:boolean;runState:RunState;runner:InventaRun}){
  const [showAssistantReview,setShowAssistantReview]=useState(inventaMode()==="ai");
  const [yearConfirmation,setYearConfirmation]=useState<{url:string;date:string;key:string|null;saved:boolean}|null>(null);
  const [sheetOptions,setSheetOptions]=useState<{url:string;title:string}[]>([]);
  const [loadingSheets,setLoadingSheets]=useState(false);
  const [service,setService]=useState("");
  const sheetTabs=tabs.filter(tab=>/^https:\/\/docs\.google\.com\/spreadsheets\/d\//.test(tab.url));
  const sheetUrl=selectedSheet||sheetTabs[0]?.url||"";
  const runBusy=["waiting","running","pausing"].includes(runState.phase);
  const selectedTitle=sheetOptions.find(sheet=>sheet.url===sheetUrl)?.title||"";
  const [clientId,setClientId]=useState("");
  const [clientSecret,setClientSecret]=useState("");
  const [sheetsStatus,setSheetsStatus]=useState<GoogleSheetsStatus>({connected:false,status:"not_connected",error:null});
  const [busy,setBusy]=useState(false);
  const [sheetError,setSheetError]=useState("");
  const [sheetNotice,setSheetNotice]=useState("");
  const [inventaReport,setInventaReport]=useState<any|null>(null);
  const [inventaReportUrl,setInventaReportUrl]=useState("");
  const activeReport=inventaReportUrl===sheetUrl?inventaReport:null;
  const needsYear=activeReport?.analysis.identification?.blocker==="unverified_date";
  const confirmedDate=yearConfirmation?.url===sheetUrl?yearConfirmation.date:undefined;
  const statusDateReady=!!(confirmedDate||activeReport?.analysis.sheet_inventory_date);
  const automaticYearConflict=runState.source===sheetUrl&&runState.phase==="error"&&runState.message.includes("inventory_year_conflict");


  const refreshSheetsStatus=useCallback(async()=>{
    if(!connected){setSheetsStatus({connected:false,status:"agent_stopped",error:null});return;}
    try{
      const result=await invoke<GoogleSheetsStatus>("get_google_sheets_status");
      setSheetsStatus(result);
      if(result.client_id)setClientId(current=>current||result.client_id||"");
    }catch(error){setSheetsStatus({connected:false,status:"unavailable",error:String(error)});}
  },[connected]);

  useEffect(()=>{
    void refreshSheetsStatus();
    if(!connected)return;
    const id=window.setInterval(()=>void refreshSheetsStatus(),2000);
    return()=>window.clearInterval(id);
  },[connected,refreshSheetsStatus]);

  const connectSheets=async()=>{
    setBusy(true);setSheetError("");setSheetNotice("");
    try{
      const message=await invoke<string>("connect_google_sheets",{clientId:clientId.trim(),clientSecret:clientSecret.trim()||null});
      setClientSecret("");
      setSheetNotice(message);
      await refreshSheetsStatus();
    }catch(error){setSheetError(String(error));}
    finally{setBusy(false);}
  };
  const disconnectSheets=async()=>{
    setBusy(true);setSheetError("");setSheetNotice("");
    try{
      await invoke("disconnect_google_sheets");
      setSheetsStatus({connected:false,status:"not_connected",error:null});
      setSheetNotice("Локальные данные авторизации удалены. При необходимости отзовите разрешение также в Google Account.");
    }catch(error){setSheetError(String(error));}
    finally{setBusy(false);}
  };
  const analyzeActiveInventa=async(inventoryYear:number)=>{
    const spreadsheetUrl=sheetUrl;
    if(!spreadsheetUrl||!activeReport||!needsYear||busy||runBusy)return;
    setBusy(true);setSheetError("");setSheetNotice("");
    const previousKey=await inventoryYearKey(spreadsheetUrl,activeReport.source);
    try{
      const result=await invoke<any>("analyze_active_inventa",{spreadsheetUrl,inventoryYear});
      const key=await inventoryYearKey(spreadsheetUrl,result.source);
      if(previousKey&&key!==previousKey)throw Error("inventory_year_source_changed");
      const date=result.analysis.identification?.inventory_date;
      if(!date||!date.startsWith(inventoryYear+"-")||result.analysis.identification.blocker){
        setSheetError("Не удалось подтвердить дату. Проверь название листа и год.");return;
      }
      let saved=false;
      try{if(key){localStorage.setItem(key,String(inventoryYear));saved=true;}}catch{/* Session still works. */}
      setYearConfirmation({url:spreadsheetUrl,date,key,saved});
      setInventaReport(result);setInventaReportUrl(spreadsheetUrl);
      setSheetNotice(saved?"Год сохранён для этого листа.":"Год подтверждён для текущего сеанса.");
    }catch(error){setSheetError(String(error).includes("inventory_year_conflict")?
      "Год не совпадает с датой в листе. Перечитай дату листа и проверь данные.":String(error));}
    finally{setBusy(false);}
  };
  const [dateRefresh,setDateRefresh]=useState(0);
  const forgetInventoryYear=()=>{
    try{if(yearConfirmation?.key)localStorage.removeItem(yearConfirmation.key);}catch{/* Best effort. */}
    setYearConfirmation(null);setDateRefresh(x=>x+1);
  };
  const sheetsAuthorized=sheetsStatus.status==="authorized"||sheetsStatus.connected;
  // Started by Malenia from the chat: begin as soon as the sheet and access are ready.
  const autoStartDone=useRef(0);
  useEffect(()=>{
    if(!autoStart||mode!=="work"||autoStartDone.current===autoStart)return;
    const ready=connected&&sheetsAuthorized&&!!sheetUrl&&!runBusy&&!busy&&statusDateReady&&!(automaticYearConflict&&confirmedDate)&&!loadingSheets;
    if(ready){autoStartDone.current=autoStart;void runner.start(sheetUrl,confirmedDate);onAutoStarted?.(true);return;}
    const timer=window.setTimeout(()=>{if(autoStartDone.current!==autoStart){autoStartDone.current=autoStart;onAutoStarted?.(false);}},8000);
    return()=>window.clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[autoStart,connected,sheetsAuthorized,sheetUrl,runBusy,busy,statusDateReady,confirmedDate,automaticYearConflict,loadingSheets]);
  useEffect(()=>{
    if(!sheetUrl||!sheetsAuthorized||!connected)return;
    let cancelled=false;setLoadingSheets(true);setYearConfirmation(null);setInventaReportUrl("");
    (async()=>{
      const initial=await invoke<any>("analyze_active_inventa",{spreadsheetUrl:sheetUrl});
      if(cancelled)return;
      const base=sheetUrl.split("?")[0];
      setSheetOptions((initial.source.available_sheets||[]).map((sheet:{id:number;title:string})=>({url:base+"?gid="+sheet.id,title:sheet.title})));
      const key=await inventoryYearKey(sheetUrl,initial.source);
      const year=readInventoryYear(key,localStorage);
      let report=initial;
      if(key&&year!==undefined){
        if(initial.analysis.identification?.blocker==="unverified_date"){
          try{
            const candidate=await invoke<any>("analyze_active_inventa",{spreadsheetUrl:sheetUrl,inventoryYear:year});
            const currentKey=await inventoryYearKey(sheetUrl,candidate.source);
            if(cancelled)return;
            if(currentKey!==key)throw Error("inventory_year_source_changed");
            if(candidate.analysis.identification?.blocker||!candidate.analysis.identification?.inventory_date?.startsWith(year+"-"))
              throw Error("inventory_year_unverified");
            report=candidate;
            setYearConfirmation({url:sheetUrl,date:candidate.analysis.identification.inventory_date,key,saved:true});
          }catch(error){
            if(cancelled)return;
            if(/inventory_year_(conflict|source_changed|unverified)/.test(String(error))){
              try{localStorage.removeItem(key);}catch{/* Best effort. */}
              setSheetNotice("Сохранённый год не подтвердился. Проверь дату выбранного листа.");
            }else setSheetNotice("Не удалось повторно проверить сохранённый год. Попробуй обновить сведения о листе.");

          }
        }else if(initial.analysis.sheet_inventory_date&&!initial.analysis.sheet_inventory_date.startsWith(year+"-")){
          try{localStorage.removeItem(key);}catch{/* Best effort. */}
          if(!cancelled)setSheetNotice("Сохранённый год не совпал с датой листа. Используется дата из свежих данных.");
        }
      }
      if(cancelled)return;
      setInventaReport(report);setInventaReportUrl(sheetUrl);setSheetError("");
    })().catch(error=>{if(!cancelled)setSheetError(String(error));}).finally(()=>{if(!cancelled)setLoadingSheets(false);});
    return()=>{cancelled=true;};
  },[sheetUrl,sheetsAuthorized,connected,dateRefresh]);
  const statusLabel=sheetsAuthorized?"Подключён · чтение и редактирование":
    sheetsStatus.status==="authorizing"?"Ожидает подтверждения в браузере":
    sheetsStatus.status==="reauthorization_required"?"Требуется повторная авторизация":
    sheetsStatus.status==="denied"?"Доступ не предоставлен":
    sheetsStatus.status==="expired"?"Время авторизации истекло":
    sheetsStatus.status==="error"?"Ошибка авторизации":
    sheetsStatus.status==="unavailable"?"Хранилище секретов недоступно":
    sheetsStatus.status==="agent_stopped"?"Запустите локальный агент":"Не подключён";

  return <section className="page sources-page">
    {mode==="work"?<WorkspaceHeading title="Инвентаризация" icon={<Database size={22}/>}
      description="Выбери лист Google Sheets. Затем можно проверить статусы или сверить один заказ."
      action={<button className="secondary" onClick={onOpenConnections}><Plug size={16}/>Подключения</button>}/>
      :<div className="page-head"><div><h2>Источники для работы</h2><p>Настрой Google Sheets и доступ к вкладкам браузера.</p></div></div>}
    {sheetError?<p className="alert error" role="alert">{sheetError}</p>:null}
    {sheetNotice?<p className="alert success" role="status">{sheetNotice}</p>:null}
    {mode==="work"?<article className="panel inventa-workbench" aria-label="Инвентаризация">
      <div className="workbench-heading"><div><h2>Работа с листом</h2><p>Можно проверить статусы всего листа или отдельно сверить товар по одному заказу.</p></div><span className={"workbench-status "+(runBusy?"working":"")}>{runBusy?"В процессе":runState.phase==="completed"?"Завершено":"Инвентаризация"}</span></div>
      <label>Таблица и лист<select value={sheetUrl} disabled={runBusy||busy} onChange={e=>{onSelectSheet(e.target.value);setSheetNotice("");}}>
        {!sheetTabs.length?<option value="">Передай вкладку инвентаризации через расширение</option>:null}
        {sheetTabs.filter(tab=>!sheetOptions.some(sheet=>sheet.url===tab.url)).map(tab=><option value={tab.url} key={tab.id}>{tab.title} · открытый лист</option>)}
        {sheetOptions.map(sheet=><option value={sheet.url} key={sheet.url}>{sheet.title}</option>)}
      </select></label>
      {(confirmedDate||activeReport?.analysis.sheet_inventory_date)?<p>Дата листа: <b>{confirmedDate||activeReport.analysis.sheet_inventory_date}</b>
        {confirmedDate?<button className="secondary" disabled={busy||runBusy||loadingSheets} onClick={forgetInventoryYear}>{yearConfirmation?.saved?"Забыть сохранённый год":"Уточнить год заново"}</button>:null}</p>:null}
      {automaticYearConflict?<button className="secondary" disabled={busy||runBusy||loadingSheets} onClick={forgetInventoryYear}>Перечитать дату листа</button>:null}
      {inventaReportUrl===sheetUrl&&inventaReport?.analysis.identification?<div className="sources-notice">
        <b>Подготовка к опознанию</b>{inventaReport.analysis.identification.blocker?
          <p>{({select_tab:"Выбери точную вкладку Инвента.",ambiguous_columns:"В листе есть неоднозначные заголовки.",unverified_date:"Не удалось подтвердить дату листа."} as Record<string,string>)[inventaReport.analysis.identification.blocker]||"Лист пока не готов к опознанию."}</p>:
          <p>Дата опознания: {inventaReport.analysis.identification.inventory_date}. Готовы к поиску: {inventaReport.analysis.identification.ready} · Нужна проверка исходных данных: {inventaReport.analysis.identification.review}. Это результат чтения листа, не сверки с Asgard и Трекером.</p>}
        {inventaReport.analysis.identification.blocker==="unverified_date"&&sheetUrl&&!loadingSheets?
          <InventoryYearPreview key={sheetUrl} busy={busy||runBusy} run={year=>void analyzeActiveInventa(year)}/>:null}
      </div>:null}
      {inventaReportUrl===sheetUrl&&inventaReport?.analysis.identification?.inventory_date&&
        !inventaReport.analysis.identification.blocker&&(inventaReport.analysis.identification.routes?.direct??0)>0?
        <InventoryLookup key={sheetUrl+"|"+inventaReport.analysis.identification.inventory_date}
          tabs={tabs} spreadsheetUrl={sheetUrl} inventoryYear={Number(inventaReport.analysis.identification.inventory_date.slice(0,4))}
          disabled={busy||runBusy||loadingSheets||!connected||!sheetsAuthorized} onBusy={setBusy}/>:null}
      {!sheetsAuthorized?<div className="work-empty"><Plug size={24}/><b>Подключите Google Sheets</b><p>Это нужно для чтения инвентаризации и сохранения результатов.</p><button className="secondary" onClick={onOpenConnections}>Настроить подключение <ArrowUpRight size={15}/></button></div>:!sheetUrl?<div className="work-empty"><Globe2 size={24}/><b>Передайте таблицу из браузера</b><p>Откройте инвентаризацию → расширение Малении → «Использовать эту вкладку».</p></div>:null}
      {loadingSheets?<p role="status">Загружаю названия листов и дату…</p>:null}
      <div className="inventory-status-actions"><div className="inventory-section-heading"><strong>Проверка статусов листа</strong><small>Сначала DataLens, затем Asgard. Эта проверка может обновлять статусы в выбранном листе.</small></div>
      <InventaMode onMode={mode=>setShowAssistantReview(mode==="ai")} disabled={busy||runBusy}/>
      <div className="google-actions">
        <button className="primary" disabled={!connected||!sheetsAuthorized||!sheetUrl||loadingSheets||busy||runBusy||!statusDateReady||(automaticYearConflict&&!!confirmedDate)} onClick={()=>void runner.start(sheetUrl,confirmedDate)}><Play size={16}/>{runState.phase==="paused"||runState.phase==="error"?"Продолжить проверку":"Начать проверку"}</button>
        
        {runBusy?<button className="secondary" disabled={runState.phase==="pausing"} onClick={()=>runner.pause()}>{runState.phase==="pausing"?"Ставим на паузу…":"Приостановить"}</button>:null}
        
      </div>
      </div>
      <div className={"inventa-progress phase-"+runState.phase} role="status" aria-live="polite"><b>{runState.phase==="error"?"Проверка остановлена":runState.phase==="pausing"?"Останавливаю поиск":runState.phase==="paused"?"Проверка на паузе":runState.phase==="completed"?"Проверка завершена":runState.total?`${runState.processed} из ${runState.total} заказов проверено`:runBusy?"Подготавливаю проверку":!sheetsAuthorized?"Нужно подключить Google":!sheetUrl?"Передайте таблицу из браузера":"Готова начать"}</b><p>{runState.message}</p>
        {runState.total>0?<progress aria-label="Прогресс разбора" max={runState.total} value={runState.processed}/>:null}
      </div>
      {showAssistantReview&&runState.phase==="completed"&&runState.source===sheetUrl?<div className="google-actions"><button className="secondary" disabled={busy||loadingSheets||!connected} onClick={()=>onAskMalenia?.(statusTask(sheetUrl,selectedTitle))}><Sparkles size={15}/>Разобрать спорные строки в чате</button></div>:null}
      <div className="settings-links"><button className="secondary" disabled={!connected||!sheetsAuthorized||!sheetUrl||loadingSheets||busy||runBusy||!statusDateReady||(automaticYearConflict&&!!confirmedDate)} onClick={()=>{if(window.confirm("Начать проверку выбранного листа заново? Сохранённая позиция будет сброшена."))void runner.restart(sheetUrl,confirmedDate);}}>Начать заново</button></div>
      <details className="inventory-details"><summary>Обсудить задачу в чате</summary><p>Открывает отдельный рабочий чат по инструкциям. Не запускает проверку листа автоматически с этой кнопки.</p><div className="google-actions">
        <button className="secondary malenia-task" disabled={!connected||!sheetUrl||busy||runBusy||loadingSheets} title="Маления сама разберёт строки по вашим инструкциям и спросит перед записью" onClick={()=>onAskMalenia?.(statusTask(sheetUrl,selectedTitle))}><Sparkles size={15}/>Статусы с Маленией</button>
        <button className="secondary malenia-task" disabled={!connected||!sheetUrl||busy||runBusy||loadingSheets} title="Маления определит наименования товаров по инструкции и спросит перед записью" onClick={()=>onAskMalenia?.(namingTask(sheetUrl,selectedTitle))}><Sparkles size={15}/>Наименования с Маленией</button>
      </div></details>
    </article>:null}
    {mode==="connections"?<div className="source-settings">
    <div className="service-list">
      <button onClick={()=>setService("Браузер")}><Globe2/><strong>Яндекс Браузер</strong><small>Расширение</small><ArrowUpRight/></button>
      <button onClick={()=>setService("Google Sheets")}><Database/><strong>Google Sheets</strong><small>{statusLabel}</small><ArrowUpRight/></button>
      {["DataLens","Asgard"].map(name=>{
        const host=name==="DataLens"?"datalens.yandex-team.ru":"asgard.market.yandex-team.ru";
        const shared=tabs.some(tab=>{try{return new URL(tab.url).hostname===host;}catch{return false;}});
        return <button key={name} onClick={()=>setService(name)}><Plug/><strong>{name}</strong><small>{shared?"Вкладка передана · требуется тест":"Ожидает вкладку"}</small><ArrowUpRight/></button>;
      })}
    </div>
    {service?<WorkspaceDialog title={service} onClose={()=>setService("")}>
      {service==="Браузер"?<BrowserSetup/>:service==="Google Sheets"?<>
      <article className="panel source-card google-source-card">
        <div className="source-card-top"><span className="source-icon sheets"><Database size={19}/></span><span className={"source-state "+(sheetsAuthorized?"ready":"pending")}>{statusLabel}</span></div>
        <h2>Google Sheets · Инвентаризация</h2>
        <p>Отдельная авторизация Malenia. Запрашивается доступ на чтение и редактирование Google Sheets. Результаты проверки можно записывать в исходную таблицу. При запросе подтвердите доступ на редактирование.</p>
        {!connected?<p className="source-help">Нажмите «Запустить Малению» вверху экрана.</p>:null}
        {!sheetsAuthorized?
          <div className="google-connect-form">
            <label>Google OAuth Desktop Client ID
              <input value={clientId} onChange={e=>setClientId(e.target.value)} maxLength={300} autoComplete="off" spellCheck={false} placeholder="…apps.googleusercontent.com" disabled={!connected||busy}/>
            </label>
            <label>Client Secret <span className="source-optional">необязательно</span>
              <input type="password" value={clientSecret} onChange={e=>setClientSecret(e.target.value)} maxLength={512} autoComplete="off" spellCheck={false} placeholder="Оставь пустым, если Google не требует" disabled={!connected||busy}/>
            </label>
            <button className="primary source-action" disabled={!connected||busy||!clientId.trim()||sheetsStatus.status==="authorizing"} onClick={()=>void connectSheets()}>{busy?"Подключаем…":"Подключить Google"}</button>
            <details className="oauth-help"><summary>Где взять Client ID?</summary><p>Создай OAuth client типа Desktop и включи Google Sheets API. Если consent screen в режиме Testing, добавь свой аккаунт в Test users. Desktop-приложения являются public clients: Google указывает, что Client Secret необязателен и не может считаться защищённым секретом. Если конкретный проект требует его при обмене токена, введи его здесь — он сохранится только в Windows Credential Manager. Не отправляй его в чат. Важно: если внешний OAuth-проект оставить в режиме Testing, refresh token для этого scope истечёт через 7 дней. Для постоянной работы не оставляй внешний проект в Testing; для личного использования Google допускает исключение из полной проверки, но может показывать предупреждение о непроверенном приложении.</p></details>
          </div>:
          <>
          <div className="google-read-form">
            <div className="google-actions">
              <button className="primary" disabled={!sheetUrl||busy||runBusy||loadingSheets} onClick={()=>setDateRefresh(x=>x+1)}>{loadingSheets?"Анализируем…":"Обновить сведения о таблице"}</button>
              <button className="secondary" disabled={busy} onClick={()=>void disconnectSheets()}>Отключить Google</button>
            </div>
            <small>Маления ищет Google Sheets во вкладках, которыми ты поделился через Browser Bridge. Если gid отсутствует, она определяет лист по заголовкам инвентаризации. Подключение Google разрешает чтение и редактирование. Сам анализ таблицы не изменяет ячейки.</small>
          </div>
          {inventaReport?<div className="sheet-preview">
            <div className="sheet-preview-head"><b>{inventaReport.source.spreadsheet_title} · {inventaReport.source.sheet_title}</b><small>{inventaReport.analysis.rows_analyzed} строк</small></div>
            <div className="sources-notice"><b>Статусы</b> {Object.entries(inventaReport.analysis.status_counts).map(([k,v])=>k+": "+v).join(" · ")}</div>
            <p><b>Дубли ID:</b> {inventaReport.analysis.duplicate_order_ids.length} · <b>Ошибочные даты:</b> {inventaReport.analysis.invalid_date_rows.length} · <b>Ошибочные суммы:</b> {inventaReport.analysis.invalid_cost_rows.length} · <b>Без тикета:</b> {inventaReport.analysis.missing_ticket_rows.length}</p>
            <p><b>Дата листа для проверки:</b> {inventaReport.analysis.sheet_inventory_date||"не подтверждена"} · <b>Не заполнено:</b> {Object.entries(inventaReport.analysis.missing_required).map(([k,v])=>k+": "+v).join(" · ")||"нет"}</p>

          </div>:null}
          </> }
        {sheetsStatus.status==="authorizing"?<p className="source-help">Завершите подтверждение в системном браузере. Malenia не увидит пароль Google.</p>:null}
        {sheetsStatus.status==="denied"?<p className="source-help">Разрешение не было предоставлено. Можно повторить подключение.</p>:null}
        {sheetsStatus.status==="expired"?<p className="source-help">Окно авторизации не получило ответ вовремя. Начните подключение заново.</p>:null}
        {sheetsStatus.status==="error"?<p className="source-help">Google не подтвердил нужный scope или OAuth завершился ошибкой. Проверьте OAuth consent screen и Client ID.</p>:null}
      </article>
      </>:<p>Откройте {service==="DataLens"?"дашборд «Заказы» в DataLens":"страницу «Обратный поток» в Asgard"}. В расширении Малении выберите «Использовать эту вкладку».</p>}
    </WorkspaceDialog>:null}
    </div>:null}
  </section>;
}

function InventoryYearPreview({busy,run}:{busy:boolean;run:(year:number)=>void}){
  const [year,setYear]=useState("");
  const valid=/^(19|20|21)[0-9]{2}$/.test(year);
  return <form onSubmit={e=>{e.preventDefault();if(valid&&!busy)run(Number(year));}}>
    <label>Год листа <input type="text" inputMode="numeric" value={year} maxLength={4}
      disabled={busy} onChange={e=>setYear(e.target.value)} /></label>{" "}
    <button type="submit" className="secondary" disabled={busy||!valid}>Подтвердить год листа</button>
  </form>;
}

function Setting({icon,title,text,value,action}:{icon:ReactNode;title:string;text:string;value:string;action?:ReactNode}){return <div className="panel setting"><div className="setting-icon">{icon}</div><h3>{title}</h3><p>{text}</p><div className="setting-bottom"><b>{value}</b>{action}</div></div>;}

// ---- "Маления думает": rules for the obvious, Malenia for the rest ----
type InventaModeValue="ai"|"rules";
function inventaMode():InventaModeValue{try{return localStorage.getItem("malenia:inventa-mode")==="rules"?"rules":"ai";}catch{return "ai";}}
function InventaMode({onMode,disabled}:{onMode:(mode:InventaModeValue)=>void;disabled:boolean}){
  const [mode,setMode]=useState<InventaModeValue>(inventaMode);
  const choose=(value:InventaModeValue)=>{setMode(value);onMode(value);try{localStorage.setItem("malenia:inventa-mode",value);}catch{/* not saved */}};
  return <div className="inventa-mode" role="radiogroup" aria-label="Режим разбора">
    <button role="radio" disabled={disabled} aria-checked={mode==="ai"} className={mode==="ai"?"on":""} onClick={()=>choose("ai")}><Sparkles size={16}/><span><b>Правила + Маления</b><small>После проверки можно разобрать спорные строки в рабочем чате.</small></span></button>
    <button role="radio" disabled={disabled} aria-checked={mode==="rules"} className={mode==="rules"?"on":""} onClick={()=>choose("rules")}><ListTodo size={16}/><span><b>Только правила</b><small>Быстро и строго. Спорные строки остаются вам.</small></span></button>
  </div>;
}
function statusTask(url:string,title=""){
  return `Разбери статусы на листе инвентаризации${title?` «${title}»`:""}: ${url}

Правила уже поставили статусы там, где всё очевидно. Твоя задача — строки, где статус не поставлен или требует ручной проверки.
1. Найди в базе знаний инструкцию по статусам (search_knowledge_base) и пойми её смысл.
2. Прочитай лист (read_google_sheet) и выбери такие строки.
3. По каждой сама посмотри DataLens и Asgard в браузере, рассуди и реши статус и комментарий.
4. Покажи итог таблицей «строка — грузоместо — статус — комментарий — почему так».
5. Подготовь запись в таблицу — я подтвержу. Где не уверена — так и напиши и не записывай.`;
}
function namingTask(url:string,title=""){
  return `Определи наименования товаров на листе инвентаризации${title?` «${title}»`:""}: ${url}

1. Найди в базе знаний инструкцию по наименованиям (search_knowledge_base) и пойми её.
2. Прочитай лист (read_google_sheet) и выбери строки, где «Наименование» пустое.
3. По каждой определи тип номера, сама найди товар в Asgard через браузер и скопируй название дословно.
4. Выводы и предположения помечай в «Комментарий», как в инструкции.
5. Покажи итог таблицей «строка — номер — наименование — комментарий», затем подготовь запись в таблицу — я подтвержу.`;
}