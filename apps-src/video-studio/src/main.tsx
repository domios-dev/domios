import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import './styles/theme.css';
import { detectEmbedRoute } from './features/embeds/embed-bridge';

const FullStudioApp = lazy(() =>
  import('./App').then((m) => ({ default: m.App })),
);
const EmbedRouter = lazy(() =>
  import('./features/embeds/EmbedRouter').then((m) => ({ default: m.EmbedRouter })),
);

const rootEl = document.getElementById('root');
if (rootEl) {
  const embedRoute = detectEmbedRoute();
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <Suspense fallback={null}>
        {embedRoute ? <EmbedRouter route={embedRoute} /> : <FullStudioApp />}
      </Suspense>
    </React.StrictMode>,
  );
}
