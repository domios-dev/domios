const EFFORTS: Record<string,string> = {
  none:"None",minimal:"Minimal",low:"Low",medium:"Medium",high:"High",xhigh:"Extra high",max:"Max",ultra:"Ultra",
};

/** The name a person reads for a reasoning effort; the id Codex takes stays as it is. */
export function effortWords(id: string): string {
  if (Object.prototype.hasOwnProperty.call(EFFORTS,id)) return EFFORTS[id];
  const words = id.replace(/[_-]+/g," ").replace(/([a-z0-9])([A-Z])/g,"$1 $2").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : id;
}
