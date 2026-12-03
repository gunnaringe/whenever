// The occasions' parts that need code (the rest is CSS, see styles.css):
// Christmas snow on a canvas, and the Easter eggs' surprise.

const root = document.documentElement;
const on = (occasion: string): boolean => root.dataset.decor === 'on' && root.dataset.occasion === occasion;
const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

type Flake = { x: number; y: number; r: number; speed: number; sway: number; phase: number; angle: number; spin: number; alpha: number };

// Snow as on clock.apphub.casa (after javalin.io's): slowly spinning
// six-armed crystals sway as they fall, drawn on one canvas over the page at
// about 30 frames a second. It runs only while the page shows Christmas
// decorations, and never with reduced motion.
function snow(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  let width = 0;
  let height = 0;
  let flakes: Flake[] = [];
  let running = false;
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
  const resize = (): void => {
    const dpr = devicePixelRatio || 1;
    width = innerWidth;
    height = innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.round(Math.min(80, width * height / 15000));
    flakes = Array.from({ length: count }, () => flake(Math.random() * height));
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
  const draw = (t: number, dt: number): void => {
    ctx.clearRect(0, 0, width, height);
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
  const tick = (now: number): void => {
    if (!running) return;
    requestAnimationFrame(tick);
    if (now - last < 33) return;
    const dt = last ? Math.min(now - last, 100) / 1000 : 0;
    last = now;
    if (!sized) {
      resize();
      sized = true;
    }
    draw(now / 1000, dt);
  };
  const check = (): void => {
    const want = on('christmas') && !still();
    if (want === running) return;
    running = want;
    last = 0;
    if (want) requestAnimationFrame(tick);
    else ctx.clearRect(0, 0, width, height);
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
  const canvas = document.querySelector<HTMLCanvasElement>('.occ-snow');
  if (canvas) snow(canvas);
  const occ = document.querySelector<HTMLElement>('.occ');
  if (occ) eggs(occ);
}
