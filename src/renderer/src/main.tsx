import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/600.css';
import '@fontsource/jetbrains-mono/700.css';
import '@fontsource/press-start-2p/400.css';
import '@xterm/xterm/css/xterm.css';
import './design/tokens.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('missing #root container');

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
