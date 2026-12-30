// Line icons (24×24, stroked with currentColor). Themes change their size and
// stroke width with CSS (.ic, .ic svg); they cannot change which icon is drawn.

const P: Record<string, string> = {
  bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9|M10.3 21a1.94 1.94 0 0 0 3.4 0',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2|c9,7,4|M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  userplus: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2|c9,7,4|M19 8v6M22 11h-6',
  plus: 'M12 5v14M5 12h14',
  search: 'c11,11,7|m21 21-4.3-4.3',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  tag: 'M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z|c7,7,1.2',
  bot: 'M5 8h14a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3z|M12 8V4|c12,3,1|M9 13v2M15 13v2',
  send: 'm22 2-7 20-4-9-9-4z|M22 2 11 13',
  at: 'c12,12,4|M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8',
  check: 'M20 6 9 17l-5-5',
  x: 'M18 6 6 18M6 6l12 12',
  merge: 'c18,18,3|c6,6,3|M6 21V9a9 9 0 0 0 9 9',
  branch: 'M6 3v12|c18,6,3|c6,18,3|M18 9a9 9 0 0 1-9 9',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z|M14 2v6h6',
  right: 'm9 18 6-6-6-6',
  left: 'm15 18-6-6 6-6',
  down: 'm6 9 6 6 6-6',
  up: 'm18 15-6-6-6 6',
  updown: 'm7 15 5 5 5-5M7 9l5-5 5 5',
  anchor: 'c12,5,3|M12 22V8M5 12H2a10 10 0 0 0 20 0h-3',
  crown: 'm2 6 4 11h12l4-11-6 5-4-7-4 7z|M6 21h12',
  stop: 'M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z',
  terminal: 'm4 17 6-6-6-6M12 19h8',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  target: 'c12,12,10|c12,12,6|c12,12,2',
  flag: 'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1zM4 22v-7',
  pin: 'M12 17v5M9 10.8V4h6v6.8l3 3.2v3H6v-3z|M8 4h8',
  coins: 'c8,8,6|M18.09 10.37A6 6 0 1 1 10.34 18M7 6h1v4',
  folder: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  chat: 'M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l1.9-5.2A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z',
  wrench: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z',
  help: 'c12,12,10|M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01',
  clock: 'c12,12,10|M12 6v6l4 2',
  more: 'c12,12,1|c19,12,1|c5,12,1',
  eye: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z|c12,12,3',
  inbox: 'M22 12h-6l-2 3h-4l-2-3H2|M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z',
  hash: 'M4 9h16M4 15h16M10 3 8 21M16 3l-2 18',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  sidebar: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z|M15 3v18',
  trash: 'M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  edit: 'M12 20h9|M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
  quote: 'M3 21c3 0 7-1 7-8V5H3v7h4c0 4-2 5-4 5zM14 21c3 0 7-1 7-8V5h-7v7h4c0 4-2 5-4 5z',
  reply: 'M9 14 4 9l5-5|M20 20v-7a4 4 0 0 0-4-4H4',
  alert: 'm10.29 3.86-8.47 14.14A2 2 0 0 0 3.53 21h16.94a2 2 0 0 0 1.71-3l-8.47-14.14a2 2 0 0 0-3.42 0z|M12 9v4M12 17h.01',
  palette: 'c13.5,6.5,1|c17.5,10.5,1|c8.5,7.5,1|c6.5,12.5,1|M12 2a10 10 0 0 0 0 20c.93 0 1.5-.75 1.5-1.5 0-.39-.15-.74-.39-1.01-.24-.27-.38-.62-.38-1 0-.83.67-1.5 1.5-1.5H16a6 6 0 0 0 6-6c0-4.9-4.5-9-10-9z',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  paperclip: 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48',
  image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z|c8.5,8.5,1.5|m21 15-5-5L5 21',
  layers: 'm12 2 10 5-10 5L2 7z|m2 17 10 5 10-5M2 12l10 5 10-5',
  key: 'c7.5,15.5,5.5|m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3',
  power: 'M18.36 6.64a9 9 0 1 1-12.73 0|M12 2v10',
  sparkle: 'M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.5 2.5M15.2 15.2l2.5 2.5M6.3 17.7l2.5-2.5M15.2 8.8l2.5-2.5',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  sun: 'c12,12,4|M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
  moon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z',
  monitor: 'M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z|M8 21h8M12 17v4',
};

export type IconName = keyof typeof P;

// "c<x>,<y>,<r>" is a circle; anything else is a path.
const parts = (spec: string) => spec.split('|').map((d, i) => {
  if (d.startsWith('c')) {
    const [cx, cy, r] = d.slice(1).split(',');
    return <circle key={i} cx={cx} cy={cy} r={r} />;
  }
  return <path key={i} d={d} />;
});

export function Icon({ name, className, label }: { name: IconName | string; className?: string; label?: string }) {
  const spec = P[name];
  if (!spec) return null;
  return (
    <i className={`ic ic-${name}${className ? ` ${className}` : ''}`} aria-hidden={label ? undefined : true} aria-label={label} role={label ? 'img' : undefined}>
      <svg viewBox="0 0 24 24">{parts(spec)}</svg>
    </i>
  );
}
