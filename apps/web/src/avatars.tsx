import { useState, type CSSProperties, type ReactNode } from 'react';
import { AVATAR_SETS, AVATARS, isAvatarId, type AvatarId } from '@agentchat/shared';
import './avatars.css';

// The avatar library: drawn faces for AI members, in one style — thick dark
// outlines, flat fills, little bean eyes. The eyes glance around and blink now
// and then; each member gets its own timing, so faces side by side do not move
// together. The list of ids (and their names) is in @agentchat/shared, so the
// server can hand faces out; this file draws them.
//
// Every drawing is an SVG on a 100×100 canvas (or the crop in `view`), in three
// moving layers: .av-face drifts a little, .av-look (the eyes) glances further,
// .av-blink squeezes the eyes shut.

const INK = '#2a2221';
const ink = (w = 4.5) => ({ stroke: INK, strokeWidth: w, strokeLinecap: 'round', strokeLinejoin: 'round' } as const);

const Face = ({ children }: { children: ReactNode }) => <g className="av-face">{children}</g>;
const Look = ({ children, far }: { children: ReactNode; far?: boolean }) => <g className={far ? 'av-look far' : 'av-look'}>{children}</g>;
const Blink = ({ children }: { children: ReactNode }) => <g className="av-blink">{children}</g>;
const Eyes = ({ at, rx = 4.4, ry = 5.4 }: { at: [number, number, number, number]; rx?: number; ry?: number }) => (
  <Look><Blink>
    <ellipse cx={at[0]} cy={at[1]} rx={rx} ry={ry} fill={INK} />
    <ellipse cx={at[2]} cy={at[3]} rx={rx} ry={ry} fill={INK} />
  </Blink></Look>
);
const Smile = ({ d, w = 4.2 }: { d: string; w?: number }) => <path d={d} fill="none" {...ink(w)} />;
// Two short strokes on each cheek, as in the reference pictures.
const Blush = ({ color, left = [24.5, 63], right = [75.5, 63] }: { color: string; left?: [number, number]; right?: [number, number] }) => (
  <path d={`M${left[0]} ${left[1]} l5.5 -1.2 M${left[0] + 1} ${left[1] + 5} l5.5 -1.2 M${right[0]} ${right[1]} l-5.5 -1.2 M${right[0] - 1} ${right[1] + 5} l-5.5 -1.2`}
    fill="none" stroke={color} strokeWidth={3.4} strokeLinecap="round" />
);
const Shine = ({ d }: { d: string }) => <path d={d} fill="none" stroke="#fff" strokeOpacity={0.7} strokeWidth={3.4} strokeLinecap="round" />;

interface Art {
  bg: string;
  view?: string;          // viewBox, default the whole 100×100 canvas
  look: number;           // seconds for one round of glancing
  blink: number;          // seconds between blinks
  peek?: boolean;         // glances up first instead of sideways
  double?: boolean;       // blinks twice in a row
  draw: () => ReactNode;
}

// ---- the crew: chubby critters, one outline running off the bottom ----

const BODY = {
  cat: 'M5 112 C3 84 8 56 18 42 C16 33 17 22 23 16 C26 13 30 13.5 33 16 C36.5 19 39.5 22.5 41.5 25.5 C47 24 53 24 58.5 25.5 C60.5 22.5 63.5 19 67 16 C70 13.5 74 13 77 16 C83 22 84 33 82 42 C92 56 97 84 95 112 Z',
  bean: 'M4 112 C2 68 14 20 50 19 C86 20 98 68 96 112 Z',
};
const bearEars = (fill: string) => <>
  <circle cx={24} cy={30} r={10.5} fill={fill} {...ink()} />
  <circle cx={76} cy={30} r={10.5} fill={fill} {...ink()} />
</>;
const SMALL = 'M42 63.5 Q50 71 58 63.5';
const WIDE = 'M37 61.5 Q50 75.5 63 61.5';
const EYES: [number, number, number, number] = [38, 53, 62, 53];

const crew = (o: { body: keyof typeof BODY; fill: string; back?: ReactNode; head?: ReactNode; arm?: ReactNode; onFace?: ReactNode; smile: string; blush?: string }) => () => <>
  {o.back}
  <path d={BODY[o.body]} fill={o.fill} {...ink()} />
  {o.arm}
  {o.head}
  <Face>
    {o.blush && <Blush color={o.blush} />}
    {o.onFace}
    <Smile d={o.smile} />
    <Eyes at={EYES} />
  </Face>
</>;

const hangingArm = <path d="M8.5 76 C14 82 17.5 90 18 100 C18.2 103 16.5 105 14 104.5" fill="none" {...ink(4.2)} />;
const pawAtCheek = (fill: string) => <>
  <path d="M79 112 C79.5 99 74 90 69.5 84 C66 79.5 68.5 73 74 73.5 C79.5 74 84 80.5 86.5 88.5 C89 96.5 90.5 104 90.5 112" fill={fill} {...ink(4.2)} />
  <path d="M70 79.5 Q73 79 75 81.5" fill="none" {...ink(2.6)} />
</>;

// ---- the two original pictures, traced; the crop keeps the face large ----

const PERSIMMON = '#fda565', PERSIMMON_LEAF = '#89bd8b';
const TARO = '#bb8585', TARO_BLUSH = '#f2b396';

// ---- abstract: plain shapes with the same eyes ----

// A five-pointed star whose corners are softened with curves.
function softStar(cx: number, cy: number, outer: number, inner: number): string {
  const pts = Array.from({ length: 10 }, (_, i) => {
    const r = i % 2 ? inner : outer, a = -Math.PI / 2 + (i * Math.PI) / 5;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const;
  });
  const f = (n: number) => +n.toFixed(2);
  let d = '';
  pts.forEach((v, i) => {
    const p = pts[(i + 9) % 10]!, n = pts[(i + 1) % 10]!, t = i % 2 ? 0.14 : 0.22;
    const a = [v[0] + (p[0] - v[0]) * t, v[1] + (p[1] - v[1]) * t], b = [v[0] + (n[0] - v[0]) * t, v[1] + (n[1] - v[1]) * t];
    d += `${i ? 'L' : 'M'}${f(a[0]!)} ${f(a[1]!)} Q${f(v[0])} ${f(v[1])} ${f(b[0]!)} ${f(b[1]!)} `;
  });
  return d + 'Z';
}
const PETALS = Array.from({ length: 6 }, (_, i) => {
  const a = -Math.PI / 2 + (i * Math.PI) / 3;
  return [+(50 + 23 * Math.cos(a)).toFixed(2), +(56 + 23 * Math.sin(a)).toFixed(2)] as const;
});

// ---- ghosts: the third picture — a white sheet drifting to one side, two tall eyes, no mouth ----
// Each one bobs gently (.av-float) on top of the usual glance and blink.

const GHOST_NIGHT = '#19161d';
// Traced from the picture (86 wide, 104 tall): the round head, the side flap, and the dip in the hem.
const GHOST_RIGHT = 'M44.7 4.7 C59 4.6 70.5 11 76 20.5 C80.5 28.5 82 38 82 48 C82 63 79 76 72.5 87 C68 94.5 61 100.5 55 100.8 C51 101 48 96.5 44.7 94 C41.5 96.5 37 100.6 31 100.6 C24.5 100.6 19.5 99 18.6 94.5 L18.2 79.5 C14 78.2 9 79 5.5 78.2 C2.5 77.5 2.8 73.5 4 71 C7 65 10.5 57 11.3 48 C12 40 11.5 28 15.5 20.5 C20 11.5 31 4.8 44.7 4.7 Z';
const GHOST_LEFT = 'M41.3 4.7 C27 4.6 15.5 11 10 20.5 C5.5 28.5 4 38 4 48 C4 63 7 76 13.5 87 C18 94.5 25 100.5 31 100.8 C35 101 38 96.5 41.3 94 C44.5 96.5 49 100.6 55 100.6 C61.5 100.6 66.5 99 67.4 94.5 L67.8 79.5 C72 78.2 77 79 80.5 78.2 C83.5 77.5 83.2 73.5 82 71 C79 65 75.5 57 74.7 48 C74 40 74.5 28 70.5 20.5 C66 11.5 55 4.8 41.3 4.7 Z';
const GHOST_VIEW = '-7 -2 100 106';
// Ghosts wearing a hat need room above the head.
const GHOST_HAT_VIEW = '-12 -16 110 122';

const ghost = (o: { fill?: string; left?: boolean; behind?: ReactNode; over?: ReactNode; onFace?: ReactNode; blush?: string; mouth?: string }) => () => {
  const fill = o.fill ?? '#fff';
  const eyes: [number, number, number, number] = o.left ? [30, 37, 48, 37] : [56, 37, 74, 37];
  return (
    <g className="av-float">
      {o.behind}
      <path d={o.left ? GHOST_LEFT : GHOST_RIGHT} fill={fill} {...ink(3.6)} />
      {o.over}
      <Face>
        {o.blush && <>
          <ellipse cx={eyes[0] - 3} cy={51} rx={4.2} ry={2.4} fill={o.blush} />
          <ellipse cx={eyes[2] + 3} cy={51} rx={4.2} ry={2.4} fill={o.blush} />
        </>}
        {o.onFace}
        {o.mouth && <Smile d={o.mouth} w={3.2} />}
        <Eyes at={eyes} rx={5.2} ry={7.1} />
      </Face>
    </g>
  );
};

const ART: Record<AvatarId, Art> = {
  // The group owner: a white captain's cap with an anchor badge.
  captain: {
    bg: '#dcebf9', look: 9.5, blink: 5,
    draw: crew({
      body: 'bean', fill: '#ebc9a6', smile: SMALL, blush: '#f0a58c',
      head: <>
        <path d="M20 33 C18 19 31 8.5 50 8.5 C69 8.5 82 19 80 33 Z" fill="#fff" {...ink(4)} />
        <path d="M19.5 27 Q50 21.5 80.5 27 L80.5 34 Q50 28.5 19.5 34 Z" fill="#2f4a7a" {...ink(3.4)} />
        <path d="M24.5 34 Q50 44 75.5 34 Q50 38 24.5 34 Z" fill={INK} {...ink(3)} />
        <circle cx={50} cy={17.5} r={5} fill="#f2c14e" {...ink(2.8)} />
        <path d="M50 15.4 V20 M47.9 18.6 Q50 21 52.1 18.6" fill="none" {...ink(1.4)} />
      </>,
    }),
  },
  orange: {
    bg: '#ffe8d3', look: 9, blink: 4.4,
    draw: crew({
      body: 'bean', fill: '#f59b55', smile: SMALL, arm: hangingArm,
      head: <>
        <path d="M50 20.5 C49.5 16 48.5 12.5 47 10" fill="none" {...ink(3.4)} />
        <path d="M48 11 C47 4 55 0.5 66 2.5 C65.5 11.5 58.5 17 48 11 Z" fill="#8ccb6e" {...ink(3.4)} />
        <path d="M51 9.5 Q57 6.5 62 4.5" fill="none" {...ink(2.4)} />
      </>,
    }),
  },
  redbean: {
    bg: '#f7e3e0', look: 11, blink: 5.2,
    draw: crew({ body: 'cat', fill: '#b97e7c', smile: WIDE, blush: '#f3b08f', arm: pawAtCheek('#b97e7c') }),
  },
  // Round glasses: a natural pick for a reviewer.
  mint: {
    bg: '#ddf3ea', look: 8, blink: 3.8, peek: true,
    draw: crew({
      body: 'cat', fill: '#8fd2b5', smile: SMALL,
      onFace: <>
        <circle cx={38} cy={53} r={10} fill="#fff" fillOpacity={0.6} {...ink(3.2)} />
        <circle cx={62} cy={53} r={10} fill="#fff" fillOpacity={0.6} {...ink(3.2)} />
        <path d="M48 52 Q50 50 52 52 M28.2 51 L21 48 M71.8 51 L79 48" fill="none" {...ink(3)} />
      </>,
    }),
  },
  blueberry: {
    bg: '#e1eafc', look: 10, blink: 6, double: true,
    draw: crew({
      body: 'bean', fill: '#88a9e9', smile: SMALL, back: bearEars('#88a9e9'),
      head: <>
        <path d="M50 20 C49 14 51.5 11 55 8.5" fill="none" {...ink(3.4)} />
        <circle cx={56.5} cy={7.5} r={4.6} fill="#ffd166" {...ink(3.2)} />
      </>,
    }),
  },
  custard: {
    bg: '#fff4cf', look: 12, blink: 4.8, peek: true,
    draw: crew({
      body: 'bean', fill: '#f7d36c', smile: WIDE, blush: '#f4a487', back: bearEars('#f7d36c'),
      head: <path d="M46.5 20 C43.5 12 51.5 7.5 55 11.5 C57 14 54.5 16.5 52.5 14.5" fill="none" {...ink(3.4)} />,
    }),
  },

  // From the first picture: an orange persimmon cat with its leaf cap, one arm down.
  persimmon: {
    bg: '#ffe9d6', view: '12 0 86 86', look: 9.5, blink: 4.6,
    draw: () => <>
      <path d="M14 112 L13.8 84 C9.5 80.5 5.5 76 5 68 C4.5 60 8.5 49 12.5 41 C16.5 32 20.5 21 24.5 14 C26 11 29 10.5 30.5 13.5 C32 17 33 21.5 34.5 25 C37.5 21 40.5 16 43.5 13 C50 10 56.5 8.5 62 8 C63 5.5 65.5 4 67.5 6 C69 7.5 69.5 9.5 70 12 C79 15 87 22 89 30 C90.5 37.5 86 45.5 79.5 51 C85.5 57 91 66 93 78 C95 90 93.5 102 91 112 Z"
        fill={PERSIMMON} {...ink(4.2)} />
      <path d="M14 112 L13.6 76" fill="none" {...ink(4.2)} />
      <path d="M44 12.5 C50 11 58 11.5 64.5 15.5 C58 20 49 19.5 44 12.5 Z" fill={PERSIMMON_LEAF} {...ink(3.4)} />
      <path d="M33.8 25 C35 21.5 37.5 19.8 40 19.6 C39.2 22.6 36.8 24.2 33.8 25 Z" fill={PERSIMMON_LEAF} {...ink(2.6)} />
      <Face>
        <Smile d="M43 35.5 C49 41.5 66 42.5 82 31" w={3.8} />
        <Eyes at={[56, 30, 66, 28]} rx={2.6} ry={3.1} />
      </Face>
    </>,
  },
  // From the second picture: a taro-purple cat with blush, a paw resting at its side.
  taro: {
    bg: '#f6e6e4', view: '12 0 86 86', look: 10.5, blink: 5.4,
    draw: () => <>
      <path d="M15.5 112 L15.2 80 C11 78 6.8 74 6.2 66 C5.6 58 8.6 50.5 12.2 43 C16 35 20 24.5 24 16.5 C25.5 13 28.5 11.5 31 13.5 C33.2 15.3 35 17 37.5 17.6 C44 16.3 51 15 57 14.2 C58.5 10.5 60.5 6.8 63 7 C65.5 7.4 67.6 10.8 69.2 14.6 C78 17 86 22 88.6 29 C90.6 36 85.5 44 78 51 C84.5 57 89.6 66 91.6 77 C93.6 89 93.4 101 92 112 Z"
        fill={TARO} {...ink(4.2)} />
      <path d="M15.6 112 L15.2 74.5 M78.5 50.8 L76 51.6" fill="none" {...ink(4.2)} />
      <Face>
        <path d="M40.5 28.6 L47 28.2 M41 33.6 L46.5 33.2 M75.5 24.6 L82 24.2 M76.5 29.6 L82.5 29.3" fill="none" stroke={TARO_BLUSH} strokeWidth={3.2} strokeLinecap="round" />
        <Smile d="M44 36.5 C50 41.8 67 42.8 80.5 32.6" w={3.8} />
        <Eyes at={[56, 31, 66, 30]} rx={2.6} ry={3.1} />
      </Face>
    </>,
  },

  dot: {
    bg: '#ece6ff', look: 8.5, blink: 4.2,
    draw: () => <>
      <circle cx={50} cy={56} r={36} fill="#b9a6f2" {...ink()} />
      <Shine d="M25 50 Q27 37 38 30" />
      <Face>
        <Smile d="M46 67 Q50 70.5 54 67" w={3.6} />
        <Eyes at={[40, 55, 60, 55]} rx={4.2} ry={5.2} />
      </Face>
    </>,
  },
  block: {
    bg: '#ffe3dc', look: 10, blink: 5.6,
    draw: () => (
      <g transform="rotate(-7 50 54)">
        <rect x={17} y={21} width={66} height={66} rx={16} fill="#ff8f7a" {...ink()} />
        <Face>
          <path d="M44 68 L56 68" fill="none" {...ink(4)} />
          <Eyes at={[40, 52, 60, 52]} rx={3.6} ry={6.2} />
        </Face>
      </g>
    ),
  },
  peak: {
    bg: '#dcf5f2', look: 9, blink: 4.9, peek: true,
    draw: () => <>
      <path d="M44.6 20.5 Q50 11 55.4 20.5 L83.6 74.5 Q88.5 84 77.8 84 L22.2 84 Q11.5 84 16.4 74.5 Z" fill="#5cc9c0" {...ink()} />
      <Face>
        <Smile d="M46.5 72 Q50 75 53.5 72" w={3.6} />
        <Eyes at={[42, 62, 58, 62]} rx={3.8} ry={4.8} />
      </Face>
    </>,
  },
  cloud: {
    bg: '#d6ebff', look: 11.5, blink: 5.1,
    draw: () => <>
      <path d="M26 82 C13 82 9 67 19 61 C15 47 31 39 41 46 C45 32 68 29 73 45 C86 43 94 58 86 66 C94 73 88 84 76 82 Z" fill="#fff" {...ink()} />
      <Face>
        <ellipse cx={32} cy={70} rx={4.4} ry={2.6} fill="#ffb3c1" />
        <ellipse cx={68} cy={70} rx={4.4} ry={2.6} fill="#ffb3c1" />
        <Smile d="M46.5 69 Q50 72.5 53.5 69" w={3.6} />
        <Eyes at={[42, 62, 58, 62]} rx={3.6} ry={4.6} />
      </Face>
    </>,
  },
  drop: {
    bg: '#e0f4ff', look: 9.5, blink: 4.4,
    draw: () => <>
      <path d="M50 11 C46 18 22 45 22 64 C22 80 35 90 50 90 C65 90 78 80 78 64 C78 45 54 18 50 11 Z" fill="#6ec6f0" {...ink()} />
      <Shine d="M31 65 Q31 54 37 46" />
      <Face>
        <Smile d="M46.5 73 Q50 76 53.5 73" w={3.6} />
        <Eyes at={[41, 63, 59, 63]} rx={3.8} ry={4.8} />
      </Face>
    </>,
  },
  star: {
    bg: '#fff3c4', look: 8, blink: 3.9, double: true,
    draw: () => <>
      <path d={softStar(50, 56, 42, 21)} fill="#ffcc4d" {...ink()} />
      <Face>
        <Smile d="M47 64.5 Q50 67 53 64.5" w={3.4} />
        <Eyes at={[43.5, 56, 56.5, 56]} rx={3.2} ry={4.2} />
      </Face>
    </>,
  },
  // One big eye: the whole eye blinks, the pupil glances further than other faces.
  eye: {
    bg: '#ffe0ec', look: 7.5, blink: 4.7, peek: true,
    draw: () => <>
      <ellipse cx={50} cy={56} rx={33} ry={37} fill="#f79ac0" {...ink()} />
      <Face>
        <Smile d="M44.5 76 Q50 80.5 55.5 76" w={3.8} />
        <Blink>
          <circle cx={50} cy={52} r={15} fill="#fff" {...ink(4)} />
          <Look far>
            <circle cx={50} cy={53} r={7} fill={INK} />
            <circle cx={52.6} cy={50.4} r={2.1} fill="#fff" />
          </Look>
        </Blink>
      </Face>
    </>,
  },
  flower: {
    bg: '#e9f7dd', look: 10.5, blink: 5.3,
    draw: () => <>
      {PETALS.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={15} fill="#ff9fb2" {...ink(4)} />)}
      <circle cx={50} cy={56} r={20} fill="#ffd166" {...ink(4)} />
      <Face>
        <Smile d="M46.8 62.5 Q50 65 53.2 62.5" w={3.2} />
        <Eyes at={[44, 54, 56, 54]} rx={2.9} ry={3.7} />
      </Face>
    </>,
  },

  // The picture as it is: a white ghost on a night sky.
  ghost: { bg: GHOST_NIGHT, view: GHOST_VIEW, look: 9, blink: 4.6, draw: ghost({}) },
  // Facing the other way, with pink cheeks and a little smile.
  boo: { bg: '#2a2238', view: GHOST_VIEW, look: 10, blink: 5.2, double: true, draw: ghost({ left: true, blush: '#ffb3c8', mouth: 'M35 50 Q39 53.5 43 50' }) },
  // Glowing mint-green with a halo of light behind it.
  glow: {
    bg: '#14232a', view: GHOST_VIEW, look: 8.5, blink: 4.1, peek: true,
    draw: ghost({ fill: '#b8f0d8', behind: <circle cx={46} cy={52} r={46} fill="#5fd3a6" opacity={0.16} /> }),
  },
  // A ghost in a witch's hat.
  spook: {
    bg: '#22182f', view: GHOST_HAT_VIEW, look: 11, blink: 5.6,
    draw: ghost({
      fill: '#e6dcff',
      over: <>
        <path d="M27 13 C38 9.5 56 9.5 66 12.5 C61 4 61 -5 70 -11 C59 -10 50 -6 45 -1 C40 4 33 8 27 13 Z" fill="#7a5cc9" {...ink(3.4)} />
        <path d="M13 17 C30 9 63 8 81 15 C83 16.5 81.5 19 79 18.5 C62 14 33 14.5 15.5 20.5 C13 21.3 11.3 18.3 13 17 Z" fill="#7a5cc9" {...ink(3.4)} />
        <path d="M31 11 Q47 7.5 63 10" fill="none" stroke="#f2c14e" strokeWidth={3.2} strokeLinecap="round" />
      </>,
    }),
  },
  // A sleepy one in a nightcap; its eyes still open now and then.
  sleepy: {
    bg: '#1b2036', view: GHOST_HAT_VIEW, look: 12, blink: 3.6, double: true,
    draw: ghost({
      left: true, fill: '#dfe9ff',
      over: <>
        <path d="M11 22 C12 7 27 -2 44 0 C58 1.5 70 -3 81 4 C86 7.5 86 15 82 21 C78 17.5 74 15 70 15.5 C69.5 18 69.5 20 70 22 C51 14 30 14 11 22 Z" fill="#6e8be8" {...ink(3.4)} />
        <circle cx={83} cy={25} r={5.5} fill="#fff" {...ink(3)} />
        <path d="M10.5 22.5 Q40 11.5 70.5 22.5" fill="none" stroke="#fff" strokeWidth={6} strokeLinecap="round" />
        <path d="M10.5 22.5 Q40 11.5 70.5 22.5" fill="none" {...ink(1.6)} strokeOpacity={0.25} />
      </>,
    }),
  },
  // A ghost holding a little lantern.
  lantern: {
    bg: '#211a14', view: GHOST_VIEW, look: 9.5, blink: 4.9, peek: true,
    draw: ghost({
      fill: '#fff6e0',
      behind: <circle cx={22} cy={84} r={20} fill="#ffcf6b" opacity={0.22} />,
      over: <>
        <path d="M5 74 C10 72 16 72.5 22 75" fill="none" {...ink(3)} />
        <path d="M22 75 V78" fill="none" {...ink(2.6)} />
        <path d="M18 78.5 Q22 74.5 26 78.5" fill="none" {...ink(2.4)} />
        <rect x={15.5} y={78.5} width={13} height={15} rx={3.5} fill="#ffcf6b" {...ink(3)} />
        <path d="M18 83 H26 M18 89 H26" fill="none" {...ink(1.8)} />
      </>,
    }),
  },
};

const hash = (s: string) => [...s].reduce((n, c) => (n * 31 + c.codePointAt(0)!) >>> 0, 7);

// One library face. `seed` (the member's name) sets where in its glance and blink
// the face starts and stretches its rhythm a little, so two members never move in step.
export function AvatarArt({ id, seed = id, still }: { id: AvatarId; seed?: string; still?: boolean }) {
  const a = ART[id];
  const h = hash(seed);
  const look = a.look * (0.9 + (h % 200) / 1000);
  const style = {
    '--av-look': `${look.toFixed(2)}s`,
    '--av-delay': `${(-((h >>> 8) % 1000) / 1000 * look).toFixed(2)}s`,
    '--av-blinkp': `${a.blink}s`,
    '--av-bdelay': `${(-((h >>> 18) % 1000) / 1000 * a.blink).toFixed(2)}s`,
    ...(a.peek ? { '--av-path': 'av-peek' } : {}),
    ...(a.double ? { '--av-wink': 'av-blink2' } : {}),
  } as CSSProperties;
  return (
    <svg className={`av-art${still ? ' still' : ''}`} viewBox={a.view ?? '0 0 100 100'} style={style} aria-hidden="true" preserveAspectRatio="xMidYMid slice">
      <rect x={-50} y={-50} width={250} height={250} fill={a.bg} />
      {a.draw()}
    </svg>
  );
}

// Old definitions wrote an emoji where the library now has a face.
const LEGACY: Record<string, AvatarId> = { '⚓': 'captain' };
export const libraryAvatar = (value: string | undefined | null): AvatarId | null =>
  !value ? null : isAvatarId(value) ? value : LEGACY[value] ?? null;

// Pick a face from the library, write a short text or emoji, or leave it empty
// ('' = AgentChat hands out an unused library face when the member joins a group).
export function AvatarPicker({ value, onChange, name }: { value: string; onChange: (v: string) => void; name?: string }) {
  const art = libraryAvatar(value);
  const [text, setText] = useState(art ? '' : value);
  const sets = Object.entries(AVATAR_SETS) as [keyof typeof AVATAR_SETS, string][];
  return (
    <div className="av-picker">
      {sets.map(([set, label]) => (
        <div key={set} className="av-pick-set">
          <span className="av-pick-label">{label}</span>
          <div className="av-pick-grid">
            {AVATARS.filter(a => a.set === set).map(a => (
              <button key={a.id} type="button" className={`av-tile${art === a.id ? ' on' : ''}`} title={`${a.name}（${a.id}）`} onClick={() => onChange(a.id)}>
                <span className="av-tile-face"><AvatarArt id={a.id} seed={name || a.id} /></span>
                <small>{a.name}</small>
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="av-pick-other">
        <button type="button" className={`av-chip${!value ? ' on' : ''}`} onClick={() => { setText(''); onChange(''); }} title="加入群时自动分到一个群里没人用的头像">自动分配</button>
        <label className={`av-chip text${value && !art ? ' on' : ''}`}>文字
          <input value={text} maxLength={4} placeholder="emoji 或 1–2 个字" onChange={e => { setText(e.target.value); onChange(e.target.value); }} />
        </label>
      </div>
    </div>
  );
}
