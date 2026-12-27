import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

// After an upgrade the hashed chunk a lazy import wants (the editor, the charts) is gone and the open tab would go
// blank: reload to get the new build. Once a minute at most, so a chunk that is truly missing cannot loop.
window.addEventListener('vite:preloadError', (event) => {
  const last = Number(sessionStorage.getItem('quietus-preload-reload') ?? 0);
  // Declined: leave the event alone so the import fails with its own error, not a TypeError from an undefined module.
  if (Date.now() - last < 60_000) return;
  event.preventDefault();
  sessionStorage.setItem('quietus-preload-reload', String(Date.now()));
  location.reload();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
