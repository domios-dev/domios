export function humanizeIdentifier(id: string): string {
  const spaced = id.replace(/[_-]+/g, ' ').trim();
  if (!spaced) return id;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
