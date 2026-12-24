import { useEffect, useSyncExternalStore } from 'react';
import { DEFAULT_THEME, type ColorMode, type Scheme, type ThemeChoice, type ThemeInfo, type ThemeLayout } from '@agentchat/shared';
import { actions, useStore } from '../store.ts';

// The look on screen: the person's pick, else the creator's default, kept
// valid against the installed themes. A theme is CSS plus a layout pick; it
// never runs code here.

// The built-in default's layout, used until the theme list arrives.
export const FALLBACK_LAYOUT: ThemeLayout = {
  groupList: 'conversations', groupHeader: 'crew', messages: 'bubbles',
  attention: ['crew', 'inbox'], inspector: 'tabs', tasks: 'lanes', statusBar: false,
};

export function resolveTheme(themes: ThemeInfo[], picked: ThemeChoice | null, fallback: ThemeChoice): { theme: ThemeInfo | null; choice: ThemeChoice } {
  const find = (c: ThemeChoice | null) => (c ? themes.find(t => t.id === c.id) : undefined);
  const theme = find(picked) ?? find(fallback) ?? find(DEFAULT_THEME) ?? themes[0] ?? null;
  const base = theme && (picked?.id === theme.id ? picked : fallback.id === theme.id ? fallback : null);
  const options = Object.fromEntries((theme?.options ?? []).map(o => {
    const v = base?.options?.[o.id];
    return [o.id, o.choices.some(c => c.value === v) ? v! : o.default];
  }));
  return { theme, choice: { id: theme?.id ?? fallback.id, options } };
}

export function useTheme() {
  const themes = useStore(s => s.themes);
  const picked = useStore(s => s.myTheme);
  const fallback = useStore(s => s.defaultTheme);
  return resolveTheme(themes, picked, fallback);
}

// ---- light and dark ----

// The computer's own setting, live.
const DARK_QUERY = '(prefers-color-scheme: dark)';
const subscribeSystem = (cb: () => void) => {
  const mq = matchMedia(DARK_QUERY);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
};
export function useSystemScheme(): Scheme {
  return useSyncExternalStore(subscribeSystem, () => (matchMedia(DARK_QUERY).matches ? 'dark' : 'light'));
}

// What the page shows: the picked mode (or the computer's), when the theme has
// colors for it; otherwise the theme's own mode.
export function schemeFor(theme: Pick<ThemeInfo, 'scheme' | 'modes'> | null, mode: ColorMode, system: Scheme): { scheme: Scheme; wanted: Scheme; supported: boolean } {
  const wanted = mode === 'system' ? system : mode;
  if (!theme) return { scheme: wanted, wanted, supported: true };
  const supported = (theme.modes ?? [theme.scheme]).includes(wanted);
  return { scheme: supported ? wanted : theme.scheme, wanted, supported };
}

export function useScheme() {
  const { theme } = useTheme();
  const mode = useStore(s => s.colorMode);
  const system = useSystemScheme();
  return { mode, ...schemeFor(theme, mode, system) };
}

// Where each part of the screen goes. Places that cannot show anything with
// the other picks are dropped, and approvals always have somewhere to appear.
export function useLayout(): ThemeLayout {
  const { theme } = useTheme();
  const l = theme?.layout ?? FALLBACK_LAYOUT;
  let attention = l.attention.filter(a => a !== 'crew' || l.groupHeader === 'crew');
  if (!attention.some(a => a !== 'inbox')) attention = [...attention, 'deck'];
  return { ...l, attention };
}

const LINK_ID = 'ac-theme-css';

// Puts the theme's stylesheet in <head> and its id and options on <html>.
// The new stylesheet loads before the old one is removed, so switching never
// shows the page unstyled.
export function ThemeProvider() {
  const { theme, choice } = useTheme();
  const { scheme } = useScheme();
  useEffect(() => { actions.loadThemes().catch(() => {}); }, []);

  // Light or dark: data-mode on <html> picks the theme's colors for it, and
  // color-scheme makes the browser's own controls (scrollbars, inputs) match.
  // Set at once, also before the theme list has arrived (the login screen).
  useEffect(() => {
    const root = document.documentElement;
    const switching = root.dataset.mode && root.dataset.mode !== scheme;
    if (switching) root.classList.add('mode-switching');
    root.dataset.mode = scheme;
    root.style.colorScheme = scheme;
    if (!switching) return;
    const t = setTimeout(() => root.classList.remove('mode-switching'), 260);
    return () => { clearTimeout(t); root.classList.remove('mode-switching'); };
  }, [scheme]);

  useEffect(() => {
    if (!theme) return;
    const root = document.documentElement;
    const href = `/themes/${encodeURIComponent(theme.id)}/theme.css?v=${encodeURIComponent(theme.version)}`;
    const old = document.getElementById(LINK_ID) as HTMLLinkElement | null;
    const apply = () => {
      root.dataset.theme = theme.id;
      for (const k of Object.keys(root.dataset)) if (k.startsWith('opt') && k !== 'opt') delete root.dataset[k];
      for (const [k, v] of Object.entries(choice.options)) root.setAttribute(`data-opt-${k}`, v);
    };
    if (old?.getAttribute('href') === href) { apply(); return; }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.id = LINK_ID;
    const done = () => { apply(); if (old && old !== link) old.remove(); };
    link.onload = done;
    link.onerror = done;
    if (old) old.removeAttribute('id');
    document.head.appendChild(link);
  }, [theme?.id, theme?.version, JSON.stringify(choice.options)]);

  return null;
}
