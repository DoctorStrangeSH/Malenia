import { ArrowRight, ClipboardList, Database } from "lucide-react";
import { WorkspaceHeading } from "./WorkspaceHeading";

export function ToolCatalog({onOpen}:{onOpen:(target:"sources")=>void}) {
  return <section className="page tool-catalog" aria-labelledby="tools-title">
    <WorkspaceHeading id="tools-title" title="Инструменты" icon={<Database size={23}/>}
      description="Здесь можно запустить рабочую проверку без диалога с моделью."/>
    <button className="tool-row tool-feature" onClick={()=>onOpen("sources")}>
      <span className="tool-icon" aria-hidden="true"><ClipboardList size={23}/></span>
      <span className="tool-feature-copy"><strong>Инвентаризация</strong>
        <small>Сверить лист, проверить статусы или найти товар и тикет по одному заказу.</small>
        <span className="tool-feature-tags" aria-hidden="true"><span>Статусы листа</span><span>Сверка товара</span></span>
      </span>
      <ArrowRight size={19} aria-hidden="true"/>
    </button>
  </section>;
}
