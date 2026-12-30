import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';

// Check for new builds without interrupting the open player's audio session.
if ('serviceWorker' in navigator) {
  const updateWorker = () => {
    void navigator.serviceWorker.getRegistration()
      .then((registration) => registration?.update())
      .catch(() => {});
  };
  updateWorker();
  window.addEventListener('online', updateWorker);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') updateWorker();
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
