import React, { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';

const FullApp = lazy(() => Promise.all([import('./app/App'), import('./app/theme.css')]).then(([m]) => ({ default: m.App })));
const Embed = lazy(() => import('./embeds/EmbedRouter').then((m) => ({ default: m.EmbedRouter })));
const match = window.location.pathname.match(/\/embed\/(render-progress|mix|play)\/?$/);
let params: Record<string, unknown> = {};
try { const value = JSON.parse(new URLSearchParams(location.search).get('params') || '{}'); if (value && typeof value === 'object' && !Array.isArray(value)) params = value; } catch { /* invalid parameters produce a calm empty state */ }
const rootEl = document.getElementById('root');
if (rootEl) createRoot(rootEl).render(<React.StrictMode><Suspense fallback={null}>{match ? <Embed view={match[1]} params={params} /> : <FullApp />}</Suspense></React.StrictMode>);
