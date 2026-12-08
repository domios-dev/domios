/** The last lines of a command's output, at most 4 KiB: the finished card's "→ last line" reads from it. */
export function liveOutputTail(output: string): string {
  output = output.slice(-4097);
  const end = output.endsWith("\n") ? output.length - 1 : output.length;
  const floor = Math.max(0, end - 4096);
  let start = end;
  for (let lines = 0; start > floor && lines < 4; lines += 1) {
    const newline = output.lastIndexOf("\n", start - 1);
    if (newline < floor) return output.slice(floor, end);
    start = newline;
  }
  return output.slice(start > floor ? start + 1 : floor, end);
}
