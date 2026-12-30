// Must load first: crypto.randomUUID fallback for http on the local network (phone testing).
import './polyfills';
import React from 'react';
import ReactDOM from 'react-dom/client';
// Load the saved language before any screen renders.
import './i18n';
import App from './App';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

