// The occasions' parts that need code (the rest is CSS, see styles.css):
// Christmas snow and Halloween leaves on a canvas, and the Easter eggs'
// surprise.

const root = document.documentElement;
const on = (occasion: string): boolean => root.dataset.decor === 'on' && root.dataset.occasion === occasion;
const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

type Flake = { x: number; y: number; r: number; speed: number; sway: number; phase: number; angle: number; spin: number; alpha: number };

// One leaf: it swings from side to side like a pendulum as it sinks
// (fastest through the middle of a swing, slowing at its ends), tilts into
// the swing, and may tumble over, showing its paler back.
type Leaf = {
  x: number; y: number; size: number; sprite: number;
  sink: number; swing: number; amp: number; theta: number;
  flip: number; flipSpeed: number; tilt: number; alpha: number;
};

// Crystals and leaves fall on one canvas (.occ-canvas): Christmas snow as
// on clock.apphub.casa (after javalin.io's), over the page; Halloween
// leaves, behind the cards. About 30 frames a second, only while the page
// shows one of them, never with reduced motion.
const LEAF_COLOURS: [string, string, string][] = [
  // front, back, veins
  ['#e8742a', '#f2a66b', '#a8460f'],
  ['#c9481f', '#de8466', '#7e2a10'],
  ['#e0a526', '#efcb78', '#9a6a0c'],
  ['#b35a1f', '#cf9366', '#6e3410'],
  ['#d8622a', '#eb9d72', '#8f3912'],
];

// Leaf outlines in a 64 px box, pointing up from (0, 0), the stalk at the
// bottom: a maple, an oak and an oval one; and their veins.
const LEAF_SHAPES = [
  'M0 -28L5 -17L11 -20L9 -8L19 -14L17 -8L26 -6L20 1L23 6L12 6L14 13L3 9L2 20L-2 20L-3 9L-14 13L-12 6L-23 6L-20 1L-26 -6L-17 -8L-19 -14L-9 -8L-11 -20L-5 -17Z',
  'M0 -28Q7 -27 6 -21Q13 -20 10 -13Q17 -11 12 -4Q18 1 11 6Q15 12 7 14Q6 19 2 20L-2 20Q-6 19 -7 14Q-15 12 -11 6Q-18 1 -12 -4Q-17 -11 -10 -13Q-13 -20 -6 -21Q-7 -27 0 -28Z',
  'M0 -28C15 -18 16 8 0 20C-16 8 -15 -18 0 -28Z',
];
const LEAF_VEINS = [
  'M0 27V-24M0 4L18 -9M0 4L-18 -9M0 9L15 4M0 9L-15 4M0 -6L7 -17M0 -6L-7 -17',
  'M0 27V-24M0 -16L8 -14M0 -16L-8 -14M0 -6L12 -3M0 -6L-12 -3M0 4L10 9M0 4L-10 9',
  'M0 27V-24M0 -14L8 -17M0 -14L-8 -17M0 -4L11 -7M0 -4L-11 -7M0 6L10 3M0 6L-10 3',
];

// A leaf drawn once into a small canvas, lit from its tip, with veins.
function leafSprite(kind: number, [front, back, vein]: [string, string, string], backSide: boolean): HTMLCanvasElement {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.translate(size / 2, size / 2 + 2);
  const shape = new Path2D(LEAF_SHAPES[kind]);
  const light = g.createLinearGradient(-14, -28, 14, 22);
  light.addColorStop(0, backSide ? '#f6dcb8' : '#ffd58a');
  light.addColorStop(0.35, backSide ? back : front);
  light.addColorStop(1, backSide ? back : vein);
  g.fillStyle = light;
  g.fill(shape);
  g.strokeStyle = vein;
  g.globalAlpha = backSide ? 0.35 : 0.6;
  g.lineWidth = 1.4;
  g.lineCap = 'round';
  g.stroke(new Path2D(LEAF_VEINS[kind]));
  return c;
}

function fall(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  let scene: 'christmas' | 'halloween' | null = null;
  let width = 0;
  let height = 0;
  let flakes: Flake[] = [];
  let leaves: Leaf[] = [];
  let sprites: { front: HTMLCanvasElement; back: HTMLCanvasElement }[] = [];
  let sized = false;
  let last = 0;

  const flake = (y: number): Flake => {
    const r = 3 + Math.random() * 5; // arm length
    return {
      x: Math.random() * width, y, r,
      speed: 10 + r * 5, sway: 0.4 + Math.random(), phase: Math.random() * 6.28,
      angle: Math.random() * Math.PI / 3, spin: (Math.random() - 0.5) * 0.9,
      alpha: 0.5 + Math.random() * 0.45,
    };
  };
  const leaf = (y: number): Leaf => {
    const tumbler = Math.random() < 0.45;
    const near = 0.45 + Math.random() * 0.55; // far leaves are smaller, slower and fainter
    return {
      x: Math.random() * (width + 200) - 120, y,
      size: (26 + Math.random() * 16) * near,
      sprite: Math.floor(Math.random() * sprites.length),
      sink: (26 + Math.random() * 20) * near,
      swing: 0.8 + Math.random() * 0.8,
      amp: (30 + Math.random() * 45) * near,
      theta: Math.random() * Math.PI * 2,
      flip: Math.random() * Math.PI * 2,
      flipSpeed: tumbler ? 2 + Math.random() * 3 : 0.3 + Math.random() * 0.6,
      tilt: (Math.random() - 0.5) * 0.8,
      alpha: 0.35 + 0.65 * near,
    };
  };
  const resize = (): void => {
    const dpr = devicePixelRatio || 1;
    width = innerWidth;
    height = innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (scene === 'christmas') flakes = Array.from({ length: Math.round(Math.min(80, width * height / 15000)) }, () => flake(Math.random() * height));
    if (scene === 'halloween') {
      if (!sprites.length) {
        sprites = LEAF_COLOURS.flatMap((col) => LEAF_SHAPES.map((_, kind) => ({ front: leafSprite(kind, col, false), back: leafSprite(kind, col, true) })));
      }
      leaves = Array.from({ length: Math.round(Math.min(28, width * height / 40000)) + 6 }, () => leaf(Math.random() * height));
    }
  };
  // Six arms; longer ones also get a pair of side branches.
  const crystal = (f: Flake): void => {
    ctx.save();
    ctx.translate(f.x, f.y);
    ctx.rotate(f.angle);
    ctx.beginPath();
    for (let k = 0; k < 6; k++) {
      ctx.rotate(Math.PI / 3);
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -f.r);
      if (f.r > 4.5) {
        const by = -f.r * 0.6;
        const bl = f.r * 0.35;
        ctx.moveTo(0, by);
        ctx.lineTo(-bl * 0.8, by - bl * 0.6);
        ctx.moveTo(0, by);
        ctx.lineTo(bl * 0.8, by - bl * 0.6);
      }
    }
    ctx.stroke();
    ctx.restore();
  };
  const drawSnow = (t: number, dt: number): void => {
    ctx.strokeStyle = '#fff';
    ctx.lineCap = 'round';
    for (const f of flakes) {
      f.y += f.speed * dt;
      f.x += Math.sin(t * f.sway + f.phase) * 14 * dt;
      f.angle += f.spin * dt;
      if (f.y - f.r > height) Object.assign(f, flake(-f.r));
      ctx.globalAlpha = f.alpha;
      ctx.lineWidth = f.r > 4.5 ? 1.3 : 1;
      crystal(f);
    }
  };
  const drawLeaves = (t: number, dt: number): void => {
    const wind = 10 + 8 * Math.sin(t * 0.13) + 4 * Math.sin(t * 0.37);
    for (const l of leaves) {
      l.theta += l.swing * dt;
      const across = Math.cos(l.theta); // 1 or -1 through the middle of a swing, 0 at its ends
      l.x += (l.amp * l.swing * across + wind) * dt;
      l.y += l.sink * (0.35 + 0.95 * Math.abs(across)) * dt;
      l.flip += l.flipSpeed * dt;
      if (l.y - l.size > height || l.x - l.size > width + 120) Object.assign(l, leaf(-l.size * 2));
      const turned = Math.cos(l.flip);
      const sprite = sprites[l.sprite];
      ctx.save();
      ctx.translate(l.x, l.y);
      // Tilted into the swing, its stalk trailing; flattened as it turns over.
      ctx.rotate(l.tilt + Math.sin(l.theta) * 0.75 + Math.PI);
      ctx.scale(1, Math.max(0.12, Math.abs(turned)));
      ctx.globalAlpha = l.alpha;
      ctx.drawImage(turned >= 0 ? sprite.front : sprite.back, -l.size / 2, -l.size / 2, l.size, l.size);
      ctx.restore();
    }
  };
  const tick = (now: number): void => {
    if (!scene) return;
    requestAnimationFrame(tick);
    if (now - last < 33) return;
    const dt = last ? Math.min(now - last, 100) / 1000 : 0;
    last = now;
    if (!sized) {
      resize();
      sized = true;
    }
    ctx.clearRect(0, 0, width, height);
    if (scene === 'christmas') drawSnow(now / 1000, dt);
    else drawLeaves(now / 1000, dt);
  };
  const check = (): void => {
    const want = still() ? null : on('christmas') ? 'christmas' : on('halloween') ? 'halloween' : null;
    if (want === scene) return;
    const wasRunning = scene !== null;
    scene = want;
    sized = false;
    last = 0;
    ctx.clearRect(0, 0, width, height);
    if (want && !wasRunning) requestAnimationFrame(tick);
  };
  addEventListener('resize', () => { sized = false; });
  new MutationObserver(check).observe(root, { attributes: true, attributeFilter: ['data-occasion', 'data-decor'] });
  check();
}

// Easter: a click on the eggs in the corner (on the page's background, not
// on anything of the page's) wobbles them and sends a bunny across. The
// decorations never take the pointer, so this looks where the click was.
function eggs(occ: HTMLElement): void {
  let timer = 0;
  document.addEventListener('click', (e) => {
    if (!on('easter') || occ.classList.contains('hop')) return;
    const target = e.target as Element;
    if (target.closest('a, button, input, select, textarea, label, summary, dialog, [data-act], .card, .bar')) return;
    const box = occ.querySelector('.occ-left')?.getBoundingClientRect();
    if (!box || e.clientX < box.left || e.clientX > box.right || e.clientY < box.top + box.height * 0.4 || e.clientY > box.bottom) return;
    occ.classList.add('hop');
    clearTimeout(timer);
    timer = window.setTimeout(() => occ.classList.remove('hop'), 5200);
  });
}

export function startDecor(): void {
  const canvas = document.querySelector<HTMLCanvasElement>('.occ-canvas');
  if (canvas) fall(canvas);
  const occ = document.querySelector<HTMLElement>('.occ');
  if (occ) eggs(occ);
}
