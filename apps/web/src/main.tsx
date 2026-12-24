import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './base.css';

// Light or dark before the first paint, from the last choice in this browser,
// so a dark page never flashes white. ThemeProvider takes over once it runs.
try {
  const saved = localStorage.getItem('agentchat.colorMode');
  const dark = saved === 'dark' || (saved !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.mode = dark ? 'dark' : 'light';
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
} catch { /* storage off: ThemeProvider decides */ }

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
