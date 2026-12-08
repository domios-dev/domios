export const mapKeys=["items","controls","warnings","offsetById"] as const;
type MapKey=typeof mapKeys[number];
type Maps=Record<MapKey,Record<string,unknown>>;
type Totals=Record<MapKey,number>;
// Keep byte totals outside serialized state so they do not change eviction thresholds.
const totalsByState=new WeakMap<object,Totals>();
const ASCII_ONLY=/^[\x00-\x7f]*$/;
// 2-byte UTF-8 and valid surrogate pairs each add +1 byte per code unit; 3-byte BMP and lone surrogates add +2.
const NON_ASCII_RUN=/[\x80-\u07ff]+|(?:[\ud800-\udbff][\udc00-\udfff])+|[\u0800-\ud7ff\ue000-\uffff]+|[\ud800-\udfff]/g;
export function utf8Length(value:string):number {
  if (ASCII_ONLY.test(value)) return value.length;
  let bytes=value.length;
  NON_ASCII_RUN.lastIndex=0;
  for (let match=NON_ASCII_RUN.exec(value);match;match=NON_ASCII_RUN.exec(value)) {
    const code=match[0].charCodeAt(0);
    bytes+=(code <= 0x07ff || (code >= 0xd800 && code <= 0xdbff && match[0].length >= 2)) ? match[0].length : match[0].length*2;
  }
  return bytes;
}
function contribution(id:string, value:unknown):number {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return 0;
  return utf8Length(JSON.stringify({[id]:value}))-1;
}
function totals(state:Maps):Totals {
  let cached=totalsByState.get(state);
  if (!cached) {
    cached={items:0,controls:0,warnings:0,offsetById:0};
    for (const key of mapKeys) for (const [id,value] of Object.entries(state[key])) cached[key]+=contribution(id,value);
    totalsByState.set(state,cached);
  }
  return cached;
}
export function copyAccounting(source:Maps, target:Maps):void {
  totalsByState.set(target,{...totals(source)});
}
export function forgetAccounting(state:unknown):void {
  if (state !== null && typeof state === "object") totalsByState.delete(state);
}
export function mapBytes(state:Maps, key:MapKey):number {
  const total=totals(state)[key];
  return total ? total+1 : 2;
}
export function putEntry(state:Maps, key:MapKey, id:string, value:unknown):void {
  const cached=totals(state);
  cached[key]+=contribution(id,value)-contribution(id,state[key][id]);
  state[key][id]=value;
}
export function removeEntry(state:Maps, key:MapKey, id:string):number {
  const before=mapBytes(state,key), cached=totals(state);
  cached[key]-=contribution(id,state[key][id]);
  delete state[key][id];
  return mapBytes(state,key)-before;
}
export function clearEntries(state:Maps, key:MapKey):void {
  totals(state)[key]=0;
  state[key]=Object.create(null);
}
