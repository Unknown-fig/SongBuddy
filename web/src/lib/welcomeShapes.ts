/**
 * Shape garden geometry for the welcome overlay.
 *
 * Mirrors the native WelcomeShapesView: every tile is a 120-point radial
 * contour that morphs between organic shapes on a staggered timeline, drawn in
 * a [-50, 50] viewBox per cell. The centre cell carries the waveform mark.
 */

export const WELCOME_SAMPLES = 120;
export const WELCOME_MORPH_FRACTION = 0.17;
export const WELCOME_STATIC_MS = 2400;
export const WELCOME_MARK_PATH =
  'M13 36.5c5.2 0 5-12.5 10.2-12.5s4.8 18.5 10 18.5 5-25 10.2-25 4.8 12.5 10 12.5';

const TAU = Math.PI * 2;

type ShapeKind =
  | 'circle'
  | 'flower8'
  | 'flower6'
  | 'heart'
  | 'squircle'
  | 'squircleSoft'
  | 'starburst'
  | 'blob'
  | 'diamond';

interface LayerSpec {
  fill: string;
  scale: number;
  dx: number;
  dy: number;
  rotation: number;
  wobble: number;
  periodMs: number;
  offsetMs: number;
  kinds: ShapeKind[];
}

interface CellSpec {
  clipped: boolean;
  tint: string | null;
  layers: LayerSpec[];
}

export interface WelcomeLayerState {
  d: string;
  fill: string;
  transform: string;
}

export interface WelcomeCellState {
  clipped: boolean;
  tint: string | null;
  layers: WelcomeLayerState[];
}

function layer(
  fill: string,
  scale: number,
  dx: number,
  dy: number,
  rotation: number,
  wobble: number,
  periodMs: number,
  offsetMs: number,
  kinds: ShapeKind[],
): LayerSpec {
  return { fill, scale, dx, dy, rotation, wobble, periodMs, offsetMs, kinds };
}

const TILE_DARK = '#1d173d';
const TILE_DARK_2 = '#1c1839';

/** Nine cells in reading order, matching the native layersByCell table. */
export const WELCOME_CELLS: CellSpec[] = [
  // Row 1
  {
    clipped: false,
    tint: null,
    layers: [
      layer('#f1ecff', 1, 0, 0, 0, 0, 5800, 0, ['flower8', 'circle', 'blob', 'flower6']),
      layer('#6c52e3', 0.72, 0.07, 0.05, -8, 9, 4600, 1400, ['heart', 'flower8', 'squircleSoft', 'blob']),
      layer('#ff7597', 0.35, -0.26, 0.27, -14, 7, 5200, 900, ['heart', 'squircleSoft', 'heart']),
    ],
  },
  {
    clipped: false,
    tint: null,
    layers: [layer('#4c38a8', 0.96, 0, 0.01, 0, 0, 5600, 700, ['heart', 'flower8', 'flower6', 'heart'])],
  },
  {
    clipped: false,
    tint: null,
    layers: [layer('#3a2c88', 0.96, 0, 0, 0, 0, 5600, 2100, ['heart', 'flower8', 'squircleSoft', 'diamond'])],
  },
  // Row 2
  {
    clipped: false,
    tint: null,
    layers: [layer('#34277a', 0.99, 0, 0, 0, 0, 5200, 1700, ['flower8', 'flower6', 'squircleSoft', 'blob'])],
  },
  {
    clipped: false,
    tint: null,
    layers: [layer('#f1ecff', 1.05, 0, 0, 0, 0, 5600, 500, ['flower8', 'flower6', 'circle', 'squircleSoft', 'blob'])],
  },
  {
    clipped: true,
    tint: TILE_DARK,
    layers: [
      layer(TILE_DARK, 1.03, 0, 0, 0, 0, 6000, 0, ['squircle']),
      layer('#3adcf8', 0.48, -0.27, 0.29, 0, 0, 4200, 300, ['blob', 'squircleSoft', 'circle', 'squircleSoft']),
      layer('#ff5e9e', 0.64, 0.16, 0, 8, 6, 3600, 0, ['starburst']),
    ],
  },
  // Row 3
  {
    clipped: false,
    tint: null,
    layers: [layer('#cbc1ff', 0.96, 0, 0, 0, 0, 5400, 1000, ['squircle', 'squircleSoft', 'flower8', 'diamond'])],
  },
  {
    clipped: true,
    tint: TILE_DARK_2,
    layers: [
      layer(TILE_DARK_2, 1.03, 0, 0, 0, 0, 6000, 0, ['squircle']),
      layer('#6e89ff', 0.72, 0.16, 0.11, 0, 0, 4600, 600, ['blob', 'flower6', 'heart', 'circle']),
      layer('#ffb294', 0.38, -0.25, 0.29, 0, 0, 4800, 1500, ['blob', 'squircleSoft', 'heart']),
    ],
  },
  {
    clipped: false,
    tint: null,
    layers: [layer('#4b389f', 0.95, 0, 0, 0, 0, 5600, 2800, ['circle', 'flower8', 'blob', 'squircleSoft'])],
  },
];

function rawShape(kind: ShapeKind, theta: number): [number, number] {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  switch (kind) {
    case 'circle':
      return [c, s];
    case 'flower8': {
      const r = 1 - 0.28 * (1 - Math.pow(0.5 + 0.5 * Math.cos(8 * theta), 0.62));
      return [c * r, s * r];
    }
    case 'flower6': {
      const r = 1 - 0.26 * (1 - Math.pow(0.5 + 0.5 * Math.cos(6 * theta), 0.62));
      return [c * r, s * r];
    }
    case 'heart': {
      const t = theta + Math.PI / 2;
      const hx = 16 * Math.pow(Math.sin(t), 3);
      const hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      return [hx, -hy];
    }
    case 'squircle': {
      const e = 2 / 4.4;
      return [Math.sign(c) * Math.pow(Math.abs(c), e), Math.sign(s) * Math.pow(Math.abs(s), e)];
    }
    case 'squircleSoft': {
      const e = 2 / 2.9;
      return [Math.sign(c) * Math.pow(Math.abs(c), e), Math.sign(s) * Math.pow(Math.abs(s), e)];
    }
    case 'starburst': {
      const spikePhase = ((theta * 12) / TAU) % 1;
      const r = 0.46 + 0.54 * Math.abs(2 * spikePhase - 1);
      return [r * c, r * s];
    }
    case 'blob': {
      const r = 1 + 0.11 * Math.sin(2 * theta + 0.6) + 0.075 * Math.cos(3 * theta - 0.4) + 0.035 * Math.sin(5 * theta + 0.2);
      return [r * c, r * s];
    }
    case 'diamond':
    default: {
      const e = 2 / 1.45;
      return [Math.sign(c) * Math.pow(Math.abs(c), e), Math.sign(s) * Math.pow(Math.abs(s), e)];
    }
  }
}

/** Build a normalised contour, centred and scaled so its bounding square is [-1, 1]. */
function buildShape(kind: ShapeKind): Float64Array {
  const xs = new Float64Array(WELCOME_SAMPLES);
  const ys = new Float64Array(WELCOME_SAMPLES);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < WELCOME_SAMPLES; i++) {
    const [x, y] = rawShape(kind, (TAU * i) / WELCOME_SAMPLES);
    xs[i] = x;
    ys[i] = y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  let extent = Math.max(maxX - minX, maxY - minY) / 2;
  if (extent <= 0) extent = 1;

  const points = new Float64Array(WELCOME_SAMPLES * 2);
  for (let i = 0; i < WELCOME_SAMPLES; i++) {
    points[i * 2] = (xs[i] - centerX) / extent;
    points[i * 2 + 1] = (ys[i] - centerY) / extent;
  }
  return points;
}

const SHAPES = {} as Record<ShapeKind, Float64Array>;
const SHAPE_PATHS = {} as Record<ShapeKind, string>;

function contourPath(points: Float64Array): string {
  let d = `M${points[0].toFixed(3)} ${points[1].toFixed(3)}`;
  for (let i = 1; i < WELCOME_SAMPLES; i++) {
    d += `L${points[i * 2].toFixed(3)} ${points[i * 2 + 1].toFixed(3)}`;
  }
  return `${d}Z`;
}

for (const kind of [
  'circle',
  'flower8',
  'flower6',
  'heart',
  'squircle',
  'squircleSoft',
  'starburst',
  'blob',
  'diamond',
] as ShapeKind[]) {
  const points = buildShape(kind);
  SHAPES[kind] = points;
  SHAPE_PATHS[kind] = contourPath(points);
}

const scratch = new Float64Array(WELCOME_SAMPLES * 2);

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

function drawLayer(spec: LayerSpec, nowMs: number): WelcomeLayerState {
  const count = spec.kinds.length;
  const cycle = (((nowMs + spec.offsetMs) % spec.periodMs) + spec.periodMs) % spec.periodMs;
  const phase = cycle / spec.periodMs;

  let d: string;
  if (count > 1) {
    const pos = phase * count;
    const index = Math.min(Math.floor(pos), count - 1);
    const local = pos - index;
    if (local < WELCOME_MORPH_FRACTION) {
      const from = SHAPES[spec.kinds[index]];
      const to = SHAPES[spec.kinds[(index + 1) % count]];
      const mix = smooth(local / WELCOME_MORPH_FRACTION);
      for (let i = 0; i < WELCOME_SAMPLES * 2; i++) {
        scratch[i] = from[i] + (to[i] - from[i]) * mix;
      }
      d = contourPath(scratch);
    } else {
      d = SHAPE_PATHS[spec.kinds[(index + 1) % count]];
    }
  } else {
    d = SHAPE_PATHS[spec.kinds[0]];
  }

  const breathe = 1 + 0.014 * Math.sin(TAU * (phase + spec.offsetMs * 0.00013));
  let rotation = spec.rotation;
  if (spec.wobble !== 0) rotation += spec.wobble * Math.sin(TAU * phase);
  // The viewBox spans 100 units per cell; native maps a contour radius of 1
  // to half the cell times the layer scale, i.e. 50 viewBox units.
  const scale = 50 * spec.scale * breathe;

  return {
    d,
    fill: spec.fill,
    transform: `translate(${(spec.dx * 100).toFixed(2)} ${(spec.dy * 100).toFixed(2)}) rotate(${rotation.toFixed(2)}) scale(${scale.toFixed(3)})`,
  };
}

/** Full garden state at a point on the timeline. */
export function welcomeSceneAt(nowMs: number): WelcomeCellState[] {
  return WELCOME_CELLS.map((cell) => ({
    clipped: cell.clipped,
    tint: cell.tint,
    layers: cell.layers.map((spec) => drawLayer(spec, nowMs)),
  }));
}
