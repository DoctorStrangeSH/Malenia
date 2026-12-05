export type InventoryCheckpoint={
  v:1; cursor:number; writes:boolean; year:number;
  phase:"running"|"result"|"stopped"|"write_unconfirmed";
  outcome?:string; row?:number; trackerChecked?:boolean; sheetWrite?:string; blockedSource?:"asgard"|"tracker";
};

const maxRow=10001;
const code=(value:unknown):value is string=>typeof value==="string"&&/^[a-z][a-z0-9_]{0,80}$/.test(value);
const row=(value:unknown):value is number=>typeof value==="number"&&Number.isInteger(value)&&value>=0&&value<=maxRow;

export function decodeInventoryCheckpoint(raw:string|null):InventoryCheckpoint|null {
  if(!raw||raw.length>768)return null;
  try {
    const value=JSON.parse(raw);
    if(value?.v!==1||!row(value.cursor)||typeof value.writes!=="boolean"||
       !Number.isInteger(value.year)||value.year<1900||value.year>9999||
       !["running","result","stopped","write_unconfirmed"].includes(value.phase)||
       value.phase==="write_unconfirmed"&&!value.writes)return null;
    return {v:1,cursor:value.cursor,writes:value.writes,year:value.year,phase:value.phase,
      ...(code(value.outcome)?{outcome:value.outcome}:{}),
      ...(row(value.row)&&value.row>1?{row:value.row}:{}),
      ...(typeof value.trackerChecked==="boolean"?{trackerChecked:value.trackerChecked}:{}),
      ...(code(value.sheetWrite)?{sheetWrite:value.sheetWrite}:{}),
      ...(["asgard","tracker"].includes(value.blockedSource)?{blockedSource:value.blockedSource}:{})};
  }catch{return null;}
}

export async function inventoryCheckpointKey(raw:string,year:number){
  const u=new URL(raw);
  const sheet=u.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]+)\/edit\/?$/);
  const gids=u.searchParams.getAll("gid");
  if(u.origin!=="https://docs.google.com"||u.username||u.password||!sheet||gids.length!==1||
     !/^\d{1,16}$/.test(gids[0])||!Number.isInteger(year)||year<1900||year>9999)return null;
  // Do not store the URL, sheet ID, product, order, or ticket in this checkpoint.
  const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(sheet[1]+"\n"+BigInt(gids[0])));
  return "malenia:inventory-lookup:v1:"+Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,"0")).join("");
}

export function needsWriteReview(checkpoint:InventoryCheckpoint|null){
  return !!checkpoint?.writes&&(checkpoint.phase==="running"||checkpoint.phase==="write_unconfirmed");
}
