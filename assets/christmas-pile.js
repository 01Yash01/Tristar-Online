/**
 * A pile of snow along the bottom of the screen that shoppers can sweep with the mouse.
 *
 * - The pile grows from nothing to its full height over the first minutes of a visit. It is kept in
 *   sessionStorage, so it carries on from page to page and short visits still see it build.
 * - Moving the pointer through the snow pushes it along like a plough; faster moves throw some of it
 *   up, and thrown snow falls back and lands on the pile. A fast scroll shakes a little snow loose.
 * - While nobody touches it, the only work is a small growth step twice a second, drawn once, and that
 *   slows to every 2 seconds once the pile is full. Hidden tabs do nothing.
 * - The Stop snow button stops all the snow and remembers the choice (localStorage).
 * - At the end of a page the pile fades away, so it never covers the footer's last links.
 *
 * CSS shows the element only on screens at least 750px wide and 500px tall, and never for shoppers who
 * reduce motion; the script follows the same media query. The canvas ignores clicks and taps.
 */

const START_KEY = 'christmas-snow-start';
const PILE_KEY = 'christmas-snow-pile';
const STILL_KEY = 'christmas-snow-still';
const STILL_CLASS = 'christmas-still';
const MEDIA = '(min-width: 750px) and (min-height: 500px) and (prefers-reduced-motion: no-preference)';

/** Width of one column of the pile, in CSS pixels. */
const COL = 3;
/** The steepest slope snow keeps before it slides (about 30 degrees). */
const MAX_STEP = COL * 0.58;
/** Thrown snow in the air at once, at most. */
const MAX_LOOSE = 320;
const TAU = Math.PI * 2;

/**
 * @typedef {object} PileOptions
 * @property {number} height - The highest the pile grows, in pixels.
 * @property {number} minutes - Minutes of a visit until the pile is full.
 * @property {number} plough - Radius of the pointer's plough, in pixels.
 * @property {number} throwHeight - How high thrown snow can fly, in pixels.
 * @property {number} throwShare - Share of swept snow that a fast move throws, from 0 to 1.
 * @property {number} gravity - Pull on thrown snow, in pixels per second squared.
 */

/** @type {PileOptions} */
const DEFAULTS = { height: 30, minutes: 3, plough: 22, throwHeight: 70, throwShare: 0.6, gravity: 900 };

/**
 * @typedef {object} Flake
 * @property {number} x
 * @property {number} y
 * @property {number} vx
 * @property {number} vy
 * @property {number} r - Radius.
 * @property {number} m - Snow it carries, in pixel-columns.
 * @property {number} ph - Phase of its flutter.
 */

const rand = (/** @type {number} */ min, /** @type {number} */ max) => min + Math.random() * (max - min);
const clamp = (/** @type {number} */ value, /** @type {number} */ min, /** @type {number} */ max) =>
  Math.max(min, Math.min(max, value));

class ChristmasPile extends HTMLElement {
  /** @type {PileOptions} */
  #options = { ...DEFAULTS };
  /** @type {AbortController | null} */
  #controller = null;
  /** @type {MediaQueryList | null} */
  #media = null;
  /** @type {HTMLCanvasElement | null} */
  #canvas = null;
  /** @type {CanvasRenderingContext2D | null} */
  #ctx = null;
  /** @type {CanvasGradient | null} */
  #fill = null;
  #pile = new Float32Array(0);
  #scratch = new Float32Array(0);
  #dunes = new Float32Array(0);
  /** @type {Flake[]} */
  #loose = [];
  #width = 0;
  #height = 0;
  /** Distance of the canvas from the left of the window. */
  #left = 0;
  #cols = 0;
  #dpr = 1;
  #frame = 0;
  #lastFrame = 0;
  /** @type {ReturnType<typeof setTimeout> | 0} */
  #growTimer = 0;
  /** @type {ReturnType<typeof setTimeout> | 0} */
  #resizeTimer = 0;
  #pointer = { x: 0, y: 0, lastX: 0, lastY: 0, vx: 0, vy: 0, time: 0, inside: false };
  /** @type {{ el: Element | null, y: number, time: number }} */
  #scroll = { el: null, y: 0, time: 0 };
  #tucked = false;

  connectedCallback() {
    const height = Number(this.dataset.height);
    const minutes = Number(this.dataset.minutes);
    if (height > 0) this.#options.height = height;
    if (minutes > 0) this.#options.minutes = minutes;

    const canvas = this.querySelector('canvas');
    if (!(canvas instanceof HTMLCanvasElement)) return;
    this.#canvas = canvas;
    this.#ctx = canvas.getContext('2d');

    this.#media = matchMedia(MEDIA);
    this.#media.addEventListener('change', this.#update);
    this.#button?.addEventListener('click', this.#toggleStill);
    this.#update();
  }

  disconnectedCallback() {
    this.#media?.removeEventListener('change', this.#update);
    this.#button?.removeEventListener('click', this.#toggleStill);
    this.#stop();
  }

  /**
   * Changes the pile's behaviour while it runs. The theme sets height and minutes from theme settings;
   * the other options exist for trying values out.
   * @param {Partial<PileOptions>} options
   */
  configure(options) {
    const heightChanged = options.height !== undefined && options.height !== this.#options.height;
    Object.assign(this.#options, options);
    if (heightChanged && this.#controller) {
      this.style.setProperty('--christmas-pile-height', `${this.#options.height}px`);
      this.#resize();
    }
  }

  /** Fills the pile at once, as if the visit had lasted long enough. */
  fill() {
    this.#setElapsed(this.#options.minutes * 60);
    for (let c = 0; c < this.#cols; c++) this.#pile[c] = this.#options.height * (0.55 + 0.4 * this.#dunes[c]);
    this.#settle(6);
    this.#draw();
  }

  /** Empties the pile and starts the visit's clock again. */
  clear() {
    this.#setElapsed(0);
    this.#pile.fill(0);
    this.#loose.length = 0;
    this.#draw();
  }

  get #button() {
    const button = this.querySelector('.christmas-pile__button');
    return button instanceof HTMLButtonElement ? button : null;
  }

  get #still() {
    return document.documentElement.classList.contains(STILL_CLASS);
  }

  #update = () => {
    this.#syncButton();
    if (this.#media?.matches && !this.#still) this.#start();
    else this.#stop();
  };

  #start() {
    if (this.#controller || !this.#canvas || !this.#ctx) return;
    this.#controller = new AbortController();
    const { signal } = this.#controller;

    this.#resize();
    this.#restore();
    this.#scroll = { el: null, y: 0, time: 0 };

    addEventListener('pointermove', this.#onPointerMove, { passive: true, signal });
    document.addEventListener('pointerout', this.#onPointerOut, { passive: true, signal });
    // Scroll events don't bubble, and this theme scrolls the page wrapper rather than the document,
    // so listen while they travel down instead
    document.addEventListener('scroll', this.#onScroll, { capture: true, passive: true, signal });
    addEventListener('resize', this.#onResize, { passive: true, signal });
    addEventListener('pagehide', this.#save, { signal });
    document.addEventListener('visibilitychange', this.#onVisibility, { signal });

    this.#draw();
    this.#grow();
    const wrapper = document.querySelector('.page-wrapper');
    const scroller = wrapper && wrapper.scrollHeight > wrapper.clientHeight ? wrapper : document.scrollingElement;
    if (scroller) this.#tuck(scroller);
  }

  #stop() {
    if (!this.#controller) return;
    this.#save();
    this.#controller.abort();
    this.#controller = null;
    this.#tucked = false;
    this.classList.remove('christmas-pile--tucked');
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    clearTimeout(this.#growTimer);
    clearTimeout(this.#resizeTimer);
    this.#growTimer = 0;
    this.#loose.length = 0;
    this.#ctx?.clearRect(0, 0, this.#canvas?.width ?? 0, this.#canvas?.height ?? 0);
  }

  #toggleStill = () => {
    const still = !this.#still;
    document.documentElement.classList.toggle(STILL_CLASS, still);
    try {
      if (still) localStorage.setItem(STILL_KEY, '1');
      else localStorage.removeItem(STILL_KEY);
    } catch {
      // Storage can be blocked; the choice then lasts for this page only
    }
    this.#update();
  };

  #syncButton() {
    const button = this.#button;
    const label = button?.querySelector('.christmas-pile__label');
    if (!button || !label) return;
    const text = this.#still ? button.dataset.startLabel : button.dataset.stopLabel;
    if (text && label.textContent !== text) label.textContent = text;
  }

  /* Time ---------------------------------------------------------------------------------------- */

  #elapsed() {
    try {
      const now = Date.now();
      let start = Number(sessionStorage.getItem(START_KEY));
      if (!start || start > now) {
        start = now;
        sessionStorage.setItem(START_KEY, String(now));
      }
      return (now - start) / 1000;
    } catch {
      return (performance.now() - (this.#startedAt ??= performance.now())) / 1000;
    }
  }

  /** @type {number | undefined} */
  #startedAt;

  /** @param {number} seconds */
  #setElapsed(seconds) {
    try {
      sessionStorage.setItem(START_KEY, String(Date.now() - seconds * 1000));
    } catch {
      this.#startedAt = performance.now() - seconds * 1000;
    }
  }

  /** The average height the pile should have by now: none at first, most of it by the end. */
  #target() {
    const t = Math.min(1, this.#elapsed() / (this.#options.minutes * 60));
    return this.#options.height * 0.7 * (1 - (1 - t) * (1 - t));
  }

  #mean() {
    let sum = 0;
    for (let c = 0; c < this.#cols; c++) sum += Math.min(this.#pile[c], this.#options.height);
    return this.#cols ? sum / this.#cols : 0;
  }

  /* Growth -------------------------------------------------------------------------------------- */

  #grow = () => {
    this.#growTimer = 0;
    if (!this.#controller) return;
    if (document.hidden) return;

    const target = this.#target();
    const behind = target - this.#mean();
    let changed = this.#compact(0.5);
    if (behind > 0.02) {
      // Refills at up to 1.2% of the full height a second, so swept snow comes back slowly
      const add = Math.min(behind, this.#options.height * 0.006);
      this.#snowfall(add * this.#cols);
      changed = true;
    }
    if (changed) {
      this.#settle(2);
      this.#smooth(1);
      if (!this.#frame) this.#draw();
    }

    const full = this.#elapsed() >= this.#options.minutes * 60 && behind <= 0.02 && !changed;
    this.#growTimer = setTimeout(this.#grow, full ? 2000 : 500);
  };

  /**
   * Lets snow land in small heaps, more on the crests of gentle dunes so the pile looks drifted.
   * @param {number} amount - Snow to add, in pixel-columns.
   */
  #snowfall(amount) {
    const drops = Math.max(4, Math.round(this.#width / 80));
    const each = amount / drops;
    for (let i = 0; i < drops; i++) {
      let c = (Math.random() * this.#cols) | 0;
      if (Math.random() > this.#dunes[c]) c = (Math.random() * this.#cols) | 0;
      this.#deposit(c, each, 3, this.#options.height);
    }
  }

  /**
   * Adds snow around a column with triangle weights.
   * @param {number} c - Column.
   * @param {number} amount - Snow, in pixel-columns.
   * @param {number} spread - Columns on each side.
   * @param {number} cap - Highest a column may get.
   */
  #deposit(c, amount, spread, cap) {
    const total = (spread + 1) * (spread + 1);
    for (let k = -spread; k <= spread; k++) {
      const i = c + k;
      if (i < 0 || i >= this.#cols) continue;
      this.#pile[i] = Math.min(cap, this.#pile[i] + (amount * (spread + 1 - Math.abs(k))) / total);
    }
  }

  /**
   * Lets snow slide off slopes steeper than about 30 degrees, alternating direction so neither side
   * wins.
   * @param {number} passes
   * @returns {boolean} Whether any snow still moved noticeably.
   */
  #settle(passes) {
    const p = this.#pile;
    const n = this.#cols;
    let moved = 0;
    for (let pass = 0; pass < passes; pass++) {
      const forward = pass % 2 === 0;
      for (let k = 1; k < n; k++) {
        const c = forward ? k : n - k;
        const d = p[c] - p[c - 1];
        if (d > MAX_STEP) {
          const m = (d - MAX_STEP) * 0.5;
          p[c] -= m;
          p[c - 1] += m;
          if (m > moved) moved = m;
        } else if (d < -MAX_STEP) {
          const m = (-d - MAX_STEP) * 0.5;
          p[c] += m;
          p[c - 1] -= m;
          if (m > moved) moved = m;
        }
      }
    }
    return moved > 0.03;
  }

  /**
   * Softens the surface a little, so swept and thrown snow settles into rounded shapes instead of
   * ragged steps. Keeps the amount of snow the same.
   * @param {number} passes
   */
  #smooth(passes) {
    const n = this.#cols;
    if (n < 3) return;
    if (this.#scratch.length !== n) this.#scratch = new Float32Array(n);
    for (let pass = 0; pass < passes; pass++) {
      const p = this.#pile;
      const q = this.#scratch;
      q[0] = p[0] + 0.2 * (p[1] - p[0]);
      q[n - 1] = p[n - 1] + 0.2 * (p[n - 2] - p[n - 1]);
      for (let c = 1; c < n - 1; c++) q[c] = p[c] + 0.2 * (p[c - 1] - 2 * p[c] + p[c + 1]);
      this.#pile = q;
      this.#scratch = p;
    }
  }

  /* Sweeping ------------------------------------------------------------------------------------ */

  /** @param {PointerEvent} event */
  #onPointerMove = (event) => {
    const top = innerHeight - this.#height;
    const y = event.clientY - top;
    const pointer = this.#pointer;
    const reach = this.#height - this.#options.height * 1.6 - this.#options.plough;

    if (y < reach) {
      pointer.inside = false;
      return;
    }

    const x = event.clientX - this.#left;
    if (pointer.inside && pointer.time) {
      const dt = Math.max(4, event.timeStamp - pointer.time) / 1000;
      pointer.vx = pointer.vx * 0.4 + clamp((x - pointer.x) / dt, -3000, 3000) * 0.6;
      pointer.vy = pointer.vy * 0.4 + clamp((y - pointer.y) / dt, -3000, 3000) * 0.6;
    } else {
      pointer.lastX = x;
      pointer.lastY = y;
      pointer.vx = 0;
      pointer.vy = 0;
    }

    pointer.x = x;
    pointer.y = y;
    pointer.time = event.timeStamp;
    pointer.inside = true;
    this.#run();
  };

  /** @param {PointerEvent} event */
  #onPointerOut = (event) => {
    if (!event.relatedTarget) this.#pointer.inside = false;
  };

  /**
   * Moves the plough from where it was last frame to where the pointer is now, in short steps.
   * @returns {number} Snow cleared, in pixel-columns.
   */
  #plough() {
    const pointer = this.#pointer;
    const speed = Math.hypot(pointer.vx, pointer.vy);
    const dx = pointer.x - pointer.lastX;
    const dy = pointer.y - pointer.lastY;
    const distance = Math.hypot(dx, dy);
    if (speed < 25 || distance < 0.5) return 0;

    const steps = Math.max(1, Math.ceil(distance / 6));
    const dir = Math.abs(dx) > Math.abs(dy) * 0.35 ? Math.sign(dx) : 0;
    const throwShare = clamp((speed - 120) / 1400, 0, 1) * this.#options.throwShare;

    let cleared = 0;
    for (let s = 1; s <= steps; s++) {
      const x = pointer.lastX + (dx * s) / steps;
      const y = pointer.lastY + (dy * s) / steps;
      cleared += this.#cut(x, y, dir, throwShare, speed);
    }
    pointer.lastX = pointer.x;
    pointer.lastY = pointer.y;
    return cleared;
  }

  /**
   * Clears snow out of a circle at (x, y) and pushes or throws it.
   * @param {number} x
   * @param {number} y
   * @param {number} dir - -1 left, 1 right, 0 both ways.
   * @param {number} throwShare - Share of the cleared snow that flies.
   * @param {number} speed - Pointer speed, in pixels per second.
   * @returns {number} Snow cleared, in pixel-columns.
   */
  #cut(x, y, dir, throwShare, speed) {
    const r = this.#options.plough;
    const p = this.#pile;
    const c0 = Math.max(0, Math.floor((x - r) / COL));
    const c1 = Math.min(this.#cols - 1, Math.ceil((x + r) / COL));
    let cleared = 0;

    for (let c = c0; c <= c1; c++) {
      const offset = c * COL - x;
      if (Math.abs(offset) > r) continue;
      const keep = Math.max(0, this.#height - (y + Math.sqrt(r * r - offset * offset)));
      if (p[c] <= keep) continue;

      const take = p[c] - keep;
      p[c] = keep;
      cleared += take;

      const flying = take * throwShare;
      if (flying > 0.15) this.#throw(c, keep, take, flying, dir, speed);
      else this.#push(c, take, dir, r, x);
    }

    return cleared;
  }

  /**
   * Pushes snow just past the edge of the plough, so it heaps up ahead of it like a ridge.
   * @param {number} c
   * @param {number} amount
   * @param {number} dir
   * @param {number} r
   * @param {number} x
   */
  #push(c, amount, dir, r, x) {
    const cap = this.#options.height * 1.6;
    if (dir === 0) {
      const side = c * COL < x ? -1 : 1;
      const edge = Math.round((x + side * (r + COL)) / COL);
      this.#deposit(clamp(edge, 0, this.#cols - 1), amount, 2, cap);
      return;
    }
    const edge = Math.round((x + dir * (r + COL * 2)) / COL);
    this.#deposit(clamp(edge, 0, this.#cols - 1), amount, 3, cap);
  }

  /**
   * Throws part of the cleared snow into the air and pushes the rest.
   * @param {number} c
   * @param {number} keep - Height left in the column.
   * @param {number} take - Snow cleared from the column.
   * @param {number} flying - Snow that flies.
   * @param {number} dir
   * @param {number} speed
   */
  #throw(c, keep, take, flying, dir, speed) {
    const pointer = this.#pointer;
    const room = MAX_LOOSE - this.#loose.length;
    const pieces = Math.min(room, Math.max(1, Math.round(flying)));
    const mass = pieces > 0 ? flying / pieces : 0;
    const lift = Math.sqrt(2 * this.#options.gravity * this.#options.throwHeight);

    for (let i = 0; i < pieces; i++) {
      this.#loose.push({
        x: c * COL + rand(-1, 1),
        y: this.#height - keep - rand(0, take),
        vx: clamp(pointer.vx * rand(0.35, 0.8) + (dir || rand(-1, 1)) * rand(10, 60), -900, 900),
        vy: -Math.min(lift, rand(40, 110) + Math.min(speed, 2200) * rand(0.06, 0.16)),
        r: rand(1.2, 2.6),
        m: mass,
        ph: rand(0, TAU),
      });
    }

    const rest = take - (pieces > 0 ? flying : 0);
    if (rest > 0) this.#push(c, rest, dir, this.#options.plough, pointer.x);
  }

  /* Scrolling ----------------------------------------------------------------------------------- */

  /** @param {Event} event */
  #onScroll = (event) => {
    // Only the page's own scrolling counts, not menus, slideshows or carousels that scroll inside it
    const el = event.target instanceof Element ? event.target : document.scrollingElement;
    if (!el || el.clientHeight < innerHeight * 0.6 || el.scrollHeight < el.clientHeight + 100) return;

    const now = performance.now();
    const y = el.scrollTop;
    const last = this.#scroll;
    if (last.el === el) {
      const dt = now - last.time;
      const speed = dt > 0 && dt < 250 ? (Math.abs(y - last.y) / dt) * 1000 : 0;
      if (speed > 1800) this.#shake(speed);
    }
    this.#scroll = { el, y, time: now };
    this.#tuck(el);
  };

  /**
   * Fades the pile away at the end of a page that scrolls, and back when the shopper scrolls up.
   * @param {Element} el - The element that scrolls the page.
   */
  #tuck(el) {
    const scrollable = el.scrollHeight > el.clientHeight + 100;
    const atEnd = scrollable && el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    if (atEnd === this.#tucked) return;
    this.#tucked = atEnd;
    this.classList.toggle('christmas-pile--tucked', atEnd);
  }

  /**
   * Shakes a little snow loose from the top of the pile.
   * @param {number} speed - Scroll speed, in pixels per second.
   */
  #shake(speed) {
    const lift = Math.sqrt(2 * this.#options.gravity * this.#options.throwHeight * 0.7);
    for (let i = 0; i < 3 && this.#loose.length < MAX_LOOSE; i++) {
      const c = (Math.random() * this.#cols) | 0;
      if (this.#pile[c] < 3) continue;
      const mass = 0.6;
      this.#pile[c] -= mass;
      this.#loose.push({
        x: c * COL,
        y: this.#height - this.#pile[c],
        vx: rand(-50, 50),
        vy: -Math.min(lift, rand(70, 90) + Math.min(speed, 6000) * 0.03),
        r: rand(1, 2),
        m: mass,
        ph: rand(0, TAU),
      });
    }
    this.#run();
  }

  /* Animation ----------------------------------------------------------------------------------- */

  #run() {
    if (this.#frame || !this.#controller) return;
    this.#lastFrame = performance.now();
    this.#frame = requestAnimationFrame(this.#tick);
  }

  /** @param {number} now */
  #tick = (now) => {
    this.#frame = 0;
    const dt = Math.min(0.033, Math.max(0.001, (now - this.#lastFrame) / 1000));
    this.#lastFrame = now;
    const pointer = this.#pointer;

    if (performance.now() - pointer.time > 80) {
      pointer.vx *= 0.5;
      pointer.vy *= 0.5;
    }
    const cleared = pointer.inside ? this.#plough() : 0;
    const flying = this.#loose.length > 0;
    if (flying) this.#fly(dt);
    const settling = this.#settle(2);
    if (cleared > 0 || flying || settling) {
      this.#smooth(1);
      this.#draw();
    }

    // Pointer moves ask for frames themselves, so the loop only goes on while snow moves by itself
    if (this.#loose.length || settling) this.#frame = requestAnimationFrame(this.#tick);
  };

  /**
   * Moves thrown snow: gravity, air that slows it and a little flutter. It lands where it meets the
   * pile; snow that leaves the screen is gone.
   * @param {number} dt
   */
  #fly(dt) {
    const loose = this.#loose;
    const gravity = this.#options.gravity;
    const drag = Math.exp(-1.6 * dt);
    const cap = this.#options.height * 1.6;

    for (let i = loose.length - 1; i >= 0; i--) {
      const f = loose[i];
      f.vy = Math.min(f.vy + gravity * dt, 260);
      f.vx *= drag;
      f.ph += dt * 6;
      f.x += (f.vx + Math.sin(f.ph) * 14) * dt;
      f.y += f.vy * dt;

      if (f.x < -6 || f.x > this.#width + 6) {
        loose.splice(i, 1);
        continue;
      }
      const c = clamp((f.x / COL) | 0, 0, this.#cols - 1);
      if (f.vy > 0 && f.y >= this.#height - this.#pile[c]) {
        this.#deposit(c, f.m, 1, cap);
        loose.splice(i, 1);
      }
    }
  }

  /**
   * Lets heaps pushed above the full height sink back slowly.
   * @param {number} dt
   * @returns {boolean} Whether any heap sank.
   */
  #compact(dt) {
    const max = this.#options.height;
    const keep = Math.exp(-0.5 * dt);
    let sank = false;
    for (let c = 0; c < this.#cols; c++) {
      const excess = this.#pile[c] - max;
      if (excess <= 0) continue;
      this.#pile[c] = excess < 0.2 ? max : max + excess * keep;
      sank = true;
    }
    return sank;
  }

  #draw() {
    const ctx = this.#ctx;
    if (!ctx) return;
    const p = this.#pile;
    const n = this.#cols;
    const w = this.#width;
    const h = this.#height;
    if (n < 2) return;

    ctx.setTransform(this.#dpr, 0, 0, this.#dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // The surface, smoothed with curves through the middle of each column pair
    const surface = new Path2D();
    surface.moveTo(0, h - p[0]);
    for (let c = 1; c < n - 1; c++) {
      surface.quadraticCurveTo(c * COL, h - p[c], (c + 0.5) * COL, h - (p[c] + p[c + 1]) / 2);
    }
    surface.lineTo(w, h - p[n - 1]);

    const body = new Path2D(surface);
    body.lineTo(w, h + 1);
    body.lineTo(0, h + 1);
    body.closePath();

    ctx.fillStyle = this.#fill ?? '#dcf0fb';
    ctx.fill(body);
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgb(64 140 190 / 0.55)';
    ctx.stroke(surface);
    // A frosty white line just under the edge makes it read as ice
    ctx.save();
    ctx.translate(0, 2);
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = 'rgb(255 255 255 / 0.75)';
    ctx.stroke(surface);
    ctx.restore();

    if (this.#loose.length) {
      ctx.beginPath();
      for (const f of this.#loose) {
        ctx.moveTo(f.x + f.r, f.y);
        ctx.arc(f.x, f.y, f.r, 0, TAU);
      }
      ctx.fillStyle = '#eef8ff';
      ctx.fill();
      ctx.lineWidth = 0.8;
      ctx.strokeStyle = 'rgb(64 140 190 / 0.45)';
      ctx.stroke();
    }
  }

  /* Size and storage ---------------------------------------------------------------------------- */

  #onResize = () => {
    clearTimeout(this.#resizeTimer);
    this.#resizeTimer = setTimeout(() => this.#resize(), 150);
  };

  #resize() {
    const canvas = this.#canvas;
    const ctx = this.#ctx;
    if (!canvas || !ctx) return;

    // This theme scrolls its page wrapper, so keep the pile clear of the wrapper's scrollbar
    const wrapper = document.querySelector('.page-wrapper');
    const scrollbar = wrapper instanceof HTMLElement ? wrapper.offsetWidth - wrapper.clientWidth : 0;
    const width = document.documentElement.clientWidth - scrollbar;
    this.style.width = scrollbar > 0 ? `${width}px` : '';
    this.#left = canvas.getBoundingClientRect().left;
    const height = canvas.clientHeight;
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (width === this.#width && height === this.#height && dpr === this.#dpr && canvas.width) return;

    const cols = Math.ceil(width / COL) + 1;
    if (cols !== this.#cols) {
      this.#pile = resample(this.#pile, cols);
      this.#scratch = new Float32Array(cols);
      this.#dunes = makeDunes(cols);
      this.#cols = cols;
    }
    this.#width = width;
    this.#height = height;
    this.#dpr = dpr;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);

    const fill = ctx.createLinearGradient(0, height - this.#options.height, 0, height);
    fill.addColorStop(0, '#f5fbff');
    fill.addColorStop(0.45, '#d9effb');
    fill.addColorStop(1, '#b2daf1');
    this.#fill = fill;
    this.#draw();
  }

  #save = () => {
    if (!this.#cols) return;
    // Snow still in the air lands where it is
    for (const f of this.#loose) {
      const c = clamp((f.x / COL) | 0, 0, this.#cols - 1);
      this.#pile[c] += f.m;
    }
    this.#loose.length = 0;

    const max = this.#options.height;
    const shares = Array.from(this.#pile, (value) => Math.round(clamp(value / max, 0, 1.6) * 100));
    try {
      sessionStorage.setItem(PILE_KEY, shares.join(','));
    } catch {
      // Storage can be blocked; the pile then starts again on the next page
    }
  };

  #restore() {
    let saved = '';
    try {
      saved = sessionStorage.getItem(PILE_KEY) ?? '';
    } catch {
      return;
    }
    if (!saved || !this.#cols) return;

    const max = this.#options.height;
    const shares = Float32Array.from(saved.split(','), (value) => (Number(value) || 0) / 100);
    const pile = resample(shares, this.#cols);
    for (let c = 0; c < this.#cols; c++) pile[c] *= max;
    this.#pile = pile;
  }

  #onVisibility = () => {
    if (document.hidden) {
      this.#save();
      clearTimeout(this.#growTimer);
      this.#growTimer = 0;
    } else if (!this.#growTimer) {
      this.#grow();
    }
  };
}

/**
 * Stretches or squeezes a row of heights to a new number of columns.
 * @param {Float32Array} values
 * @param {number} length
 * @returns {Float32Array}
 */
function resample(values, length) {
  const out = new Float32Array(length);
  if (!values.length) return out;
  if (values.length === length) {
    out.set(values);
    return out;
  }
  const scale = (values.length - 1) / Math.max(1, length - 1);
  for (let i = 0; i < length; i++) {
    const at = i * scale;
    const left = Math.floor(at);
    const right = Math.min(values.length - 1, left + 1);
    out[i] = values[left] + (values[right] - values[left]) * (at - left);
  }
  return out;
}

/**
 * Gentle dunes: a weight from about 0.35 to 1 for each column that makes snow land more on crests.
 * @param {number} cols
 * @returns {Float32Array}
 */
function makeDunes(cols) {
  const out = new Float32Array(cols);
  const a = rand(0, TAU);
  const b = rand(0, TAU);
  for (let c = 0; c < cols; c++) {
    const x = c * COL;
    const wave = (0.5 + 0.5 * Math.sin(x / 190 + a)) * (0.65 + 0.35 * Math.sin(x / 67 + b));
    out[c] = 0.35 + 0.65 * wave;
  }
  return out;
}

if (!customElements.get('christmas-pile')) customElements.define('christmas-pile', ChristmasPile);
