import type {ReactNode} from "react";

export function WorkspaceHeading({title,description,icon,action,id}: {
  title:string; description:string; icon:ReactNode; action?:ReactNode; id?:string;
}) {
  return <header className="workspace-heading">
    <span className="workspace-emblem" aria-hidden="true">{icon}</span>
    <div className="workspace-title">
      <h1 id={id}>{title}</h1>
      <p>{description}</p>
    </div>
    {action?<div className="workspace-heading-action">{action}</div>:null}
  </header>;
}
