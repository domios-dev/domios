import { allowsRange, fresh } from 'fresh';

export function isFresh(request: Request, tag: string): boolean {
  return fresh({ 'if-none-match': request.headers.get('if-none-match'), 'if-modified-since': request.headers.get('if-modified-since') },
    { getHeader: (name) => name === 'etag' ? tag : undefined });
}

export function rangeAllowed(request: Request, tag: string): boolean {
  return allowsRange({ 'if-range': request.headers.get('if-range') }, { getHeader: (name) => name === 'etag' ? tag : undefined });
}
