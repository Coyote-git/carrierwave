'use strict';

(() => {
  const prefersReducedMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isSignalTheme = document.documentElement.dataset.theme === 'signal';

  /* =====================================================================
     NOISE PRIMITIVES (value noise + fBm, zero deps)
     ===================================================================== */
  function hash2(ix, iy, seed) {
    const h = Math.sin(ix * 127.1 + iy * 311.7 + seed * 74.7) * 43758.5453123;
    return h - Math.floor(h);
  }

  function vnoise(x, y, seed) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy, seed);
    const b = hash2(ix + 1, iy, seed);
    const c = hash2(ix, iy + 1, seed);
    const d = hash2(ix + 1, iy + 1, seed);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  }

  function fbm(x, y, seed, oct) {
    let sum = 0;
    let amp = 0.5;
    let freq = 1;
    for (let i = 0; i < oct; i++) {
      sum += amp * vnoise(x * freq, y * freq, seed + i * 1.7);
      freq *= 2;
      amp *= 0.5;
    }
    return sum;
  }

  /* Shared scroll state for scroll-reactive motion & parallax */
  let lastScrollY = window.scrollY || 0;
  let scrollVel = 0;
  let scrollProgress = 0;

  function updateScrollMetrics() {
    const y = window.scrollY || 0;
    const delta = y - lastScrollY;
    lastScrollY = y;
    scrollVel = Math.max(-45, Math.min(45, scrollVel * 0.6 + delta * 0.4));
    const docH = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    scrollProgress = Math.max(0, Math.min(1, y / docH));
    const bar = document.getElementById('scroll-progress');
    if (bar) bar.style.transform = 'scaleX(' + scrollProgress.toFixed(4) + ')';
  }
  window.addEventListener('scroll', updateScrollMetrics, { passive: true });
  updateScrollMetrics();

  /* =====================================================================
     01 · FULL-BLEED HERO BAYER 8x8 DITHERED CARRIER WAVE BACKDROP
     ===================================================================== */
  function initHeroDither() {
    const canvas = document.getElementById('hero-dither');
    const hero = document.querySelector('.hero');
    if (!canvas || !hero) return;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const W = canvas.width;
    const H = canvas.height;
    const field = new Float32Array(W * H);
    const img = ctx.createImageData(W, H);
    const px = img.data;

    function buildBayer(n) {
      if (n === 1) return [[0]];
      const half = buildBayer(n / 2);
      const sz = n / 2;
      const out = Array.from({ length: n }, () => new Array(n));
      const offsets = [0, 2, 3, 1];
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const q = half[y % sz][x % sz] * 4;
          const idx = (y >= sz ? 2 : 0) + (x >= sz ? 1 : 0);
          out[y][x] = q + offsets[idx];
        }
      }
      return out;
    }

    const B8 = buildBayer(8);
    const BG = isSignalTheme ? [5, 6, 8] : [5, 6, 8];
    const MID = isSignalTheme ? [126, 138, 158] : [255, 106, 0];
    const HI = isSignalTheme ? [242, 246, 252] : [246, 248, 252];

    let t = 0;
    let pointerX = 0.72;
    let pointerY = 0.44;
    let pointerEnergy = 0;
    let active = true;

    const obs = new IntersectionObserver(
      (entries) => {
        active = entries[0] ? entries[0].isIntersecting : true;
      },
      { threshold: 0.01 }
    );
    obs.observe(hero);

    hero.addEventListener(
      'pointermove',
      (e) => {
        const r = hero.getBoundingClientRect();
        pointerX = (e.clientX - r.left) / Math.max(1, r.width);
        pointerY = (e.clientY - r.top) / Math.max(1, r.height);
        pointerEnergy = Math.min(1, pointerEnergy + 0.18);
      },
      { passive: true }
    );

    function renderFrame(tt) {
      const heroShift = Math.min(1.5, (window.scrollY || 0) / Math.max(300, hero.offsetHeight));
      const freqMod = 1 + heroShift * 0.45 + pointerEnergy * 0.22;

      for (let y = 0; y < H; y++) {
        const v = y / H;
        for (let x = 0; x < W; x++) {
          const u = x / W;
          // Push visual energy gracefully right/up so left hero copy stays super readable
          const rightBias = 0.34 + 0.66 * Math.pow(u, 0.75);

          // Modulated RF carrier envelopes that shift smoothly as you scroll
          const env1 =
            Math.sin(u * 8.2 * freqMod + tt * 0.75 + heroShift * 2.1) * 0.12 +
            Math.cos(u * 17.0 - tt * 1.1) * 0.035;
          const band1 = Math.exp(-Math.pow((v - (0.30 + env1 - heroShift * 0.08)) * 7.0, 2));

          const env2 = Math.cos(u * 11.4 * freqMod - tt * 0.95 - heroShift * 1.6) * 0.14;
          const band2 = Math.exp(-Math.pow((v - (0.54 + env2 - heroShift * 0.05)) * 5.8, 2));

          const env3 = Math.sin(u * 5.4 + tt * 0.48 + heroShift * 1.2) * 0.11;
          const band3 = Math.exp(-Math.pow((v - (0.76 + env3)) * 8.2, 2)) * 0.6;

          const n = fbm(u * 3.8 + tt * 0.06, v * 3.8 + heroShift * 0.4, 4.2, 3) * 0.34;

          const dx = u - pointerX;
          const dy = v - pointerY;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const ripple =
            (Math.sin(dist * 28 - tt * 4.2) * 0.5 + 0.5) *
            Math.exp(-dist * 4.5) *
            pointerEnergy *
            0.42;

          let val = (band1 * 0.74 + band2 * 0.88 + band3) * 0.58 * rightBias + n * rightBias * 0.65 + ripple;
          // Subtle bottom fade so hero melts seamlessly into the page
          const bottomFade = v > 0.78 ? 1 - (v - 0.78) / 0.22 : 1;
          val *= bottomFade;

          field[y * W + x] = val < 0 ? 0 : val > 1 ? 1 : val;
        }
      }

      // Bayer 8x8 3-tone quantization
      for (let y = 0; y < H; y++) {
        const row = B8[y & 7];
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const v = field[i];
          const thr = (row[x & 7] + 0.5) / 64;
          let c = BG;
          if (v > 0.72) {
            c = (v - 0.72) / 0.28 > thr ? HI : MID;
          } else if (v / 0.72 > thr) {
            c = MID;
          }
          const o = i * 4;
          px[o] = c[0];
          px[o + 1] = c[1];
          px[o + 2] = c[2];
          px[o + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    }

    renderFrame(0.8);
    if (prefersReducedMotion) return;

    let last = 0;
    function tick(now) {
      requestAnimationFrame(tick);
      if (!active || document.hidden) return;
      if (now - last < 44) return;
      last = now;
      t += 0.036 + Math.abs(scrollVel) * 0.0022;
      pointerEnergy *= 0.94;
      renderFrame(t);
    }
    requestAnimationFrame(tick);
  }

  /* =====================================================================
     02 · FULL-VIEWPORT BACKGROUND CURL-NOISE + SCROLL-REACTIVE PARTICLES
     ===================================================================== */
  function initBackgroundFlow() {
    const canvas = document.getElementById('bg-flow');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let W = 0;
    let H = 0;
    let dpr = 1;
    const COUNT = 210;
    const particles = [];
    const seed = 9.7;
    let mx = -9999;
    let my = -9999;

    function spawn(p, randomY) {
      p.x = Math.random() * W;
      p.y = randomY ? Math.random() * H : scrollVel >= 0 ? H + 12 : -12;
      p.depth = 0.35 + Math.random() * 0.95; // parallax layer multiplier
      p.life = 80 + Math.random() * 190;
      p.hot = Math.random() < 0.22;
      p.px = p.x;
      p.py = p.y;
    }

    function resize() {
      dpr = Math.min(1.5, window.devicePixelRatio || 1);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.floor(W * dpr);
      canvas.height = Math.floor(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = isSignalTheme ? '#050608' : '#050507';
      ctx.fillRect(0, 0, W, H);
      if (particles.length === 0) {
        for (let i = 0; i < COUNT; i++) {
          const p = {};
          spawn(p, true);
          particles.push(p);
        }
      }
    }

    resize();
    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener(
      'pointermove',
      (e) => {
        mx = e.clientX;
        my = e.clientY;
      },
      { passive: true }
    );

    const fadeColor = isSignalTheme ? 'rgba(5, 6, 8, 0.11)' : 'rgba(5, 6, 8, 0.11)';
    const hotColor = isSignalTheme ? 'rgba(248, 250, 255, 0.52)' : 'rgba(246, 248, 252, 0.48)';
    const midColor = isSignalTheme ? 'rgba(164, 178, 202, 0.24)' : 'rgba(255, 106, 0, 0.28)';

    function step(iters) {
      const scale = 0.0022;
      const eps = 0.025;
      const phaseOffset = scrollProgress * 2.4;

      for (let k = 0; k < iters; k++) {
        ctx.fillStyle = fadeColor;
        ctx.fillRect(0, 0, W, H);

        for (let i = 0; i < COUNT; i++) {
          const p = particles[i];
          p.px = p.x;
          p.py = p.y;

          const nx = p.x * scale;
          const ny = p.y * scale + phaseOffset;

          const n1 = fbm(nx, ny + eps, seed, 2);
          const n2 = fbm(nx, ny - eps, seed, 2);
          const n3 = fbm(nx + eps, ny, seed, 2);
          const n4 = fbm(nx - eps, ny, seed, 2);

          // Curl flow + smooth parallax shift driven by scroll velocity
          let vx = (n1 - n2) * 18 * p.depth;
          let vy = -(n3 - n4) * 18 * p.depth - scrollVel * 0.24 * p.depth;

          // Subtle pointer wake
          const dx = p.x - mx;
          const dy = p.y - my;
          const d2 = dx * dx + dy * dy;
          if (d2 < 14000 && d2 > 4) {
            const d = Math.sqrt(d2);
            const push = (1 - d / 118) * 1.4;
            vx += (dx / d) * push;
            vy += (dy / d) * push;
          }

          p.x += vx;
          p.y += vy;
          p.life -= 1;

          // Only draw segments that didn't wrap edges
          if (Math.abs(p.x - p.px) < 60 && Math.abs(p.y - p.py) < 60) {
            ctx.strokeStyle = p.hot ? hotColor : midColor;
            ctx.lineWidth = p.hot ? 1.25 : 0.9;
            ctx.beginPath();
            ctx.moveTo(p.px, p.py);
            ctx.lineTo(p.x, p.y);
            ctx.stroke();
          }

          if (p.life <= 0 || p.x < -20 || p.x > W + 20 || p.y < -30 || p.y > H + 30) {
            spawn(p, true);
          }
        }
      }
      scrollVel *= 0.88;
    }

    step(prefersReducedMotion ? 16 : 8);
    if (prefersReducedMotion) return;

    function tick() {
      requestAnimationFrame(tick);
      if (document.hidden) return;
      step(1);
    }
    requestAnimationFrame(tick);
  }

  /* =====================================================================
     03 · SCROLL REVEAL CHOREOGRAPHY
     ===================================================================== */
  function initScrollReveals() {
    const els = document.querySelectorAll('.reveal');
    if (!els.length) return;
    if (prefersReducedMotion || !('IntersectionObserver' in window)) {
      els.forEach((el) => el.classList.add('in'));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            io.unobserve(e.target);
          }
        }
      },
      { threshold: 0.08, rootMargin: '0px 0px -30px 0px' }
    );
    els.forEach((el) => io.observe(el));
  }

  /* =====================================================================
     04 · INTERACTIVE 4-LAYER ARCHITECTURE DETAILS
     ===================================================================== */
  const LAYERS = {
    l3: {
      tag: 'LAYER 03 // PROJECTIONS',
      owner: 'WRITER: DETERMINISTIC COMPILER',
      title: 'Progressive disclosure without tool-call truncation',
      desc: 'Compiled Markdown read-views that stay fast and predictable. Agents load DIRECTORY.md (~500 tokens) at session start, pick one relevant channel, and open its projection.md — complete with a live character budget meter, Needs Review banner, pinned constraints, click-to-expand long signals, and logarithmic checkpoint eras.',
      specs: [
        ['FILES', 'DIRECTORY.md + channels/<id>/projection.md'],
        ['BUDGET CAP', '24,000 chars (warn > 20k, fail > 24k)'],
        ['LONG SIGNALS', '> 240 chars collapse to 1-line + pointer'],
        ['HAND-EDIT?', 'Never — regenerated by carrier align'],
      ],
      file: 'channels/acme-app/projection.md (excerpt)',
      code: `# Acme App (acme-app)
> Domain: projects | Partition: acme-app
> Budget: 2,840 / 24,000c (12%) · 2 pin · 1 collapsed

## Needs Review (1)
- [provisional] acme-app/cache/window-ms
  Test 64ms cache window

## Active Signals (Locked)
- [constraint][PIN] acme-app/deploy/freeze
  Zero Friday prod deploys.
- [decision] acme-app/storage/engine
  SQLite WAL (supersedes Postgres).
- [decision] acme-app/architecture/retry-policy
  Exponential backoff w/ jitter...
  → signals/acme-app-architecture-retry-policy.md`,
    },
    l2: {
      tag: 'LAYER 02 // SIGNALS & CHECKPOINTS',
      owner: 'WRITER: AGENT JUDGMENT + ENGINE VALIDATION',
      title: 'Atomic state with provenance and bi-temporal dates',
      desc: 'Instead of editing sprawling prose notes until facts rot, the agent writes one small Markdown atom per fact, decision, hypothesis, or constraint. When truth changes, a new signal supersedes the old one with bidirectional links. Sitting checkpoints freeze narrative summaries and roll into power-of-two era buckets with zero deletion.',
      specs: [
        ['ATOM TYPES', 'fact | decision | hypothesis | constraint'],
        ['LIFECYCLE', 'provisional -> locked -> superseded | closed'],
        ['BI-TEMPORAL', 'effectiveDate + createdAt + reviewBy'],
        ['GUARDRAILS', 'Dup keys, Jaccard near-dups, 90d stale check'],
      ],
      file: 'channels/acme-app/signals/acme-app-storage-engine.md',
      code: `---
id: acme-app-storage-engine-20261204
key: acme-app/storage/engine
kind: decision
status: locked
partition: acme-app
effectiveDate: 2026-12-01
supersedes: acme-app-storage-engine-20260912
source: archive://laptop/claude/2026-12-04.jsonl#L184
---

Switched local persistence from Postgres to SQLite WAL.
Zero Docker footprint on laptops; median query 0.5 ms.`,
    },
    l1: {
      tag: 'LAYER 01 // APPEND-ONLY LOGS',
      owner: 'WRITER: carrier_log -> DERIVED SQLITE log_rows',
      title: 'Markdown tables on disk, parameterized SQL in queries',
      desc: 'Cross-day numeric and event series live as human-readable Markdown tables in Obsidian. On compile, CarrierWave parses numeric units (ms, lb, kg, %, mb, etc.) into a derived SQLite log_rows table. Heavy telemetry logs set projectRows: 0 so they cost 1 line in projection.md while answering avg/min/max/count/group-by SQL queries instantly.',
      specs: [
        ['STORAGE', 'channels/<id>/logs/*.md (Obsidian tables)'],
        ['SQL TABLE', '~/.carrierwave/index.db -> log_rows'],
        ['HOT / COLD', 'Last 5 rows hot OR projectRows: 0 pointer'],
        ['SECURITY', 'Parameterized SQL scoped by ALLOWED_CHANNELS'],
      ],
      file: 'channels/acme-app/logs/perf-runs.md (projectRows: 0)',
      code: `---
id: perf-runs
projectRows: 0
---
| date | endpoint | p95_ms | mem_mb | commit |
| --- | --- | --- | --- | --- |
| 2026-11-18 | /v1/search | 142 ms | 164 mb | a91c30f |
| 2026-12-02 | /v1/search | 48 ms | 118 mb | 4ceebdf |
| 2026-12-14 | /v1/search | 39 ms | 112 mb | 017bee6 |`,
    },
    l0: {
      tag: 'LAYER 00 // IMMUTABLE ARCHIVE',
      owner: 'WRITER: CRASH-SAFE WATERMARK SWEEPER',
      title: 'Raw transcripts outside Obsidian Sync, rebuildable FTS5 underneath',
      desc: 'Every conversation from Hermes profiles, Claude Code, and Antigravity CLI lands as immutable append-only JSONL under ~/CarrierWaveRaw/<host>/<source>/. Each machine writes only its own host namespace so rsync never collides. A local Node 22 node:sqlite FTS5 index rebuilds from scratch on demand and powers 96.4% Hit@10 raw retrieval.',
      specs: [
        ['FORMAT', 'Append-only JSONL per host & source'],
        ['SYNC', 'rsync over Tailscale (outside Obsidian Sync)'],
        ['SEARCH', 'Tiered AND -> BM25 OR + term-coverage boost'],
        ['FILTERS', '--partition, --after, --before date ranges'],
      ],
      file: '~/CarrierWaveRaw/laptop/claude/2026-12-04.jsonl',
      code: `// Turn 183 (user · 2026-12-04T16:12:08Z · acme-app)
{
  "session": "s_904",
  "role": "user",
  "text": "Drop Postgres? SQLite WAL handles our load."
}

// Turn 184 (assistant · 2026-12-04T16:12:21Z · acme-app)
{
  "session": "s_904",
  "role": "assistant",
  "text": "Locked acme-app/storage/engine -> SQLite WAL;
          superseded Postgres, p95 dropped to 48 ms."
}`,
    },
  };

  function initArchitecture() {
    const nodes = document.querySelectorAll('.layer-node[data-layer]');
    const elTag = document.getElementById('ld-tag');
    const elOwner = document.getElementById('ld-owner');
    const elTitle = document.getElementById('ld-title');
    const elDesc = document.getElementById('ld-desc');
    const elSpecs = document.getElementById('ld-specs');
    const elFile = document.getElementById('ld-file');
    const elCode = document.getElementById('ld-code');

    function render(key) {
      const d = LAYERS[key];
      if (!d) return;
      nodes.forEach((n) => n.setAttribute('aria-selected', String(n.dataset.layer === key)));
      elTag.textContent = d.tag;
      elOwner.textContent = d.owner;
      elTitle.textContent = d.title;
      elDesc.textContent = d.desc;
      elFile.textContent = d.file;
      elCode.textContent = d.code;

      elSpecs.textContent = '';
      for (const [k, v] of d.specs) {
        const wrap = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        wrap.append(dt, dd);
        elSpecs.appendChild(wrap);
      }
    }

    nodes.forEach((n) => {
      n.addEventListener('click', () => render(n.dataset.layer));
    });
    render('l3');
  }

  /* =====================================================================
     05 · INTERACTIVE VAULT & MCP INSPECTOR
     ===================================================================== */
  function createEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function buildDirectoryView() {
    const frag = document.createDocumentFragment();
    frag.appendChild(createEl('div', 'md-h1', '# CarrierWave Directory (Tier 0 · ~480 tokens)'));
    frag.appendChild(createEl('div', 'md-meta', 'Auto-compiled · Always loaded at session start · Open 1 channel per topic'));

    frag.appendChild(createEl('div', 'md-h2', '## General Profile'));
    frag.appendChild(createEl('div', 'md-row', '• Builder in Seattle — ships local-first tools on macOS + home Linux server.'));
    frag.appendChild(createEl('div', 'md-row', '• Hard partition rule: alex ≠ sam ≠ acme-app ≠ agent. Never cross silently.'));

    frag.appendChild(createEl('div', 'md-h2', '## Domain: projects'));
    frag.appendChild(createEl('div', 'md-row', '• acme-app (partition: acme-app) — Local-first sync engine · 1 provisional review'));

    frag.appendChild(createEl('div', 'md-h2', '## Domain: health'));
    frag.appendChild(createEl('div', 'md-row', '• alex-health (partition: alex) — Running, strength logs, allergies & Vitamin D'));
    frag.appendChild(createEl('div', 'md-row', '• sam-health (partition: sam) — Scoped household lane (CARRIER_ALLOWED_CHANNELS)'));

    frag.appendChild(createEl('div', 'md-h2', '## Domain: agent'));
    frag.appendChild(createEl('div', 'md-row', '• agent-self (partition: agent) — Shared stances, open tensions & pushback calibration'));
    return frag;
  }

  function buildAcmeView() {
    const frag = document.createDocumentFragment();
    frag.appendChild(createEl('div', 'md-h1', '# Acme App — projection.md'));
    frag.appendChild(createEl('div', 'md-meta', 'domain: projects · partition: acme-app · compiled by carrier align'));

    const meter = createEl('div', 'budget-meter');
    meter.appendChild(createEl('span', '', 'BUDGET 2,840 / 24,000c (12%)'));
    const track = createEl('div', 'budget-track');
    const fill = createEl('div', 'budget-fill');
    fill.style.width = '12%';
    track.appendChild(fill);
    meter.appendChild(track);
    frag.appendChild(meter);

    frag.appendChild(
      createEl(
        'div',
        'md-banner',
        'NEEDS REVIEW (1 provisional): acme-app/cache/window-ms — "Test 64ms cache window" (confirm with carrier_lock or dismiss with carrier_reject)'
      )
    );

    frag.appendChild(createEl('div', 'md-h2', '## Locked Signals'));

    const r1 = createEl('div', 'md-row');
    r1.append(createEl('span', 'md-tag pin', 'PIN'), createEl('span', 'md-tag', 'constraint'), document.createTextNode(' '));
    r1.append(createEl('strong', '', 'acme-app/deploy/freeze'), document.createTextNode(' — No Friday production deploys after 14:00 PT.'));
    frag.appendChild(r1);

    const r2 = createEl('div', 'md-row');
    r2.append(createEl('span', 'md-tag', 'decision'), document.createTextNode(' '));
    r2.append(createEl('strong', '', 'acme-app/storage/engine'), document.createTextNode(' — SQLite WAL mode (effective 2026-12-01; supersedes Postgres).'));
    frag.appendChild(r2);

    const r3 = createEl('div', 'md-row');
    r3.append(createEl('span', 'md-tag', 'decision'), createEl('span', 'md-tag', '>240c COLLAPSED'), document.createTextNode(' '));
    r3.append(createEl('strong', '', 'acme-app/architecture/retry-policy'), document.createTextNode(' — Exponential backoff with jitter (3 max attempts, never retry 4xx).'));
    r3.appendChild(document.createElement('br'));

    const btn = createEl('button', 'expand-trigger', '▶ CLICK TO EXPAND → signals/acme-app-architecture-retry-policy.md');
    btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');

    const fullBox = createEl(
      'div',
      'expanded-signal',
      `---
key: acme-app/architecture/retry-policy
kind: decision | status: locked | effectiveDate: 2026-11-22
source: archive://laptop/claude/2026-11-22.jsonl#L412
---
1. Retry idempotent sync calls up to 3x: 250ms, 750ms, 2250ms (+ full jitter).
2. Never retry HTTP 400/401/403/404 or schema checksum mismatches.
3. On final failure, leave local WAL watermark untouched so the next 10m sweep resumes cleanly with zero duplicate rows.`
    );

    btn.addEventListener('click', () => {
      const open = fullBox.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(open));
      btn.textContent = open
        ? '▼ COLLAPSE FULL SIGNAL (signals/acme-app-architecture-retry-policy.md)'
        : '▶ CLICK TO EXPAND → signals/acme-app-architecture-retry-policy.md';
    });

    r3.append(btn, fullBox);
    frag.appendChild(r3);

    frag.appendChild(createEl('div', 'md-h2', '## Layer 1 Logs'));
    frag.appendChild(createEl('div', 'md-row', '• perf-runs.md — COLD (projectRows: 0 · 84 rows · query via carrier_query_log)'));

    frag.appendChild(createEl('div', 'md-h2', '## Checkpoints (Logarithmic Eras)'));
    frag.appendChild(createEl('div', 'md-row', '• [2026-12-14] Shipped SQLite WAL migration; p95 dropped 142ms -> 39ms.'));
    frag.appendChild(createEl('div', 'md-row', '• [ERA 2026-06..2026-09] 14 checkpoints rolled up → expand: checkpoints/2026-06-03.md .. 2026-09-28.md'));

    return frag;
  }

  function buildHealthView() {
    const frag = document.createDocumentFragment();
    frag.appendChild(createEl('div', 'md-h1', '# Alex Health — projection.md'));
    frag.appendChild(createEl('div', 'md-meta', 'domain: health · partition: alex · isolated from sam-health'));

    const meter = createEl('div', 'budget-meter');
    meter.appendChild(createEl('span', '', 'BUDGET 4,120 / 24,000c (17%)'));
    const track = createEl('div', 'budget-track');
    const fill = createEl('div', 'budget-fill');
    fill.style.width = '17%';
    track.appendChild(fill);
    meter.appendChild(track);
    frag.appendChild(meter);

    frag.appendChild(createEl('div', 'md-h2', '## Locked Signals'));
    const s1 = createEl('div', 'md-row');
    s1.append(createEl('span', 'md-tag pin', 'PIN'), createEl('span', 'md-tag', 'constraint'), document.createTextNode(' '));
    s1.append(createEl('strong', '', 'alex/allergy/peanuts'), document.createTextNode(' — Strict peanut allergy (surfaces even when prompt only asks "dinner ideas?").'));
    frag.appendChild(s1);

    const s2 = createEl('div', 'md-row');
    s2.append(createEl('span', 'md-tag', 'decision'), document.createTextNode(' '));
    s2.append(createEl('strong', '', 'alex/training/zone2'), document.createTextNode(' — Cap aerobic base runs at 138 bpm HR until 10k block finishes.'));
    frag.appendChild(s2);

    const s3 = createEl('div', 'md-row');
    s3.append(createEl('span', 'md-tag', 'fact'), document.createTextNode(' '));
    s3.append(createEl('strong', '', 'alex/labs/vitamin-d'), document.createTextNode(' — 54 ng/mL (effective 2026-11-10; up from 29 ng/mL).'));
    frag.appendChild(s3);

    frag.appendChild(createEl('div', 'md-h2', '## Layer 1 Log Tail — workout-sets.md (last 3 of 412 rows)'));
    const tbl = createEl('table', 'md-table');
    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    for (const col of ['date', 'exercise', 'weight', 'reps']) {
      headTr.appendChild(createEl('th', '', col));
    }
    thead.appendChild(headTr);
    const tbody = document.createElement('tbody');
    const rows = [
      ['2026-12-09', 'Back Squat', '245 lb', '5'],
      ['2026-12-12', 'Overhead Press', '125 lb', '6'],
      ['2026-12-15', 'Back Squat', '255 lb', '5'],
    ];
    for (const cells of rows) {
      const tr = document.createElement('tr');
      for (const cell of cells) tr.appendChild(createEl('td', '', cell));
      tbody.appendChild(tr);
    }
    tbl.append(thead, tbody);
    frag.appendChild(tbl);

    return frag;
  }

  function buildSelfView() {
    const frag = document.createDocumentFragment();
    frag.appendChild(createEl('div', 'md-h1', '# Agent Self — projection.md'));
    frag.appendChild(createEl('div', 'md-meta', 'domain: agent · partition: agent · agent-locked, human-visible · weekly digest'));

    frag.appendChild(createEl('div', 'md-h2', '## Working Stances & Calibration (Zero Diary Fluff)'));
    const a1 = createEl('div', 'md-row');
    a1.append(createEl('span', 'md-tag', 'calibration'), document.createTextNode(' '));
    a1.append(createEl('strong', '', 'agent/calibration/premature-agreement'), document.createTextNode(' — Check first principles before validating a sudden architecture rewrite; ask what breaks if we keep the simpler version.'));
    frag.appendChild(a1);

    const a2 = createEl('div', 'md-row');
    a2.append(createEl('span', 'md-tag', 'tension'), document.createTextNode(' '));
    a2.append(createEl('strong', '', 'agent/tension/lexical-vs-hybrid'), document.createTextNode(' — FTS5 hits 96.4% Hit@10 with zero deps; re-evaluate local embeddings only if real-world synonym misses exceed 5% (reviewBy: 2027-01-15).'));
    frag.appendChild(a2);

    const a3 = createEl('div', 'md-row');
    a3.append(createEl('span', 'md-tag', 'stance'), document.createTextNode(' '));
    a3.append(createEl('strong', '', 'agent/stance/small-fixes-stay-small'), document.createTextNode(' — Never silently refactor adjacent working code; flag rough edges in one line and wait for go-ahead.'));
    frag.appendChild(a3);

    frag.appendChild(createEl('div', 'md-h2', '## Isolation Contract'));
    frag.appendChild(createEl('div', 'md-row', '• Zero private specifics from person partitions ever enter agent-self.'));
    frag.appendChild(createEl('div', 'md-row', '• Invisible to scoped guest/household MCP profiles automatically.'));
    return frag;
  }

  const VAULT_TABS = {
    dir: { path: '~/CarrierWave/DIRECTORY.md', render: buildDirectoryView },
    acme: { path: '~/CarrierWave/channels/acme-app/projection.md', render: buildAcmeView },
    health: { path: '~/CarrierWave/channels/alex-health/projection.md', render: buildHealthView },
    self: { path: '~/CarrierWave/channels/agent-self/projection.md', render: buildSelfView },
  };

  const TOOL_TABS = {
    qlog: {
      cmd: '$ carrier query-log acme-app perf-runs --group-by month --agg avg(p95_ms),max(p95_ms),count',
      out: `{
  "channel": "acme-app",
  "log": "perf-runs",
  "mode": "cold (projectRows: 0)",
  "rowsMatched": 84,
  "groups": [
    { "month": "2026-10", "count": 28,
      "avg_p95_ms": 151.4, "max_p95_ms": 218.0 },
    { "month": "2026-11", "count": 30,
      "avg_p95_ms": 136.8, "max_p95_ms": 194.0 },
    { "month": "2026-12", "count": 26,
      "avg_p95_ms": 42.1,  "max_p95_ms": 54.0  }
  ],
  "elapsedMs": 0.4
}`,
    },
    search: {
      cmd: '$ carrier search "SQLite WAL latency" --partition acme-app --after 2026-11-01',
      out: `Tiered FTS5 (Pass 1 AND -> Pass 2 BM25 OR + coverage)
Scope: partition="acme-app" · after="2026-11-01"
Result: 3 hits in 0.6 ms

[1] score=14.82 · signal · acme-app/storage/engine
    Switched local persistence from Postgres to SQLite
    WAL mode. Zero Docker footprint; median 0.5 ms.
    → signals/acme-app-storage-engine-20261204.md

[2] score=11.40 · archive · 2026-12-04T16:12:21Z
    "Locked acme-app/storage/engine -> SQLite WAL;
     verified p95 latency drop to 48 ms."
    → archive://laptop/claude/2026-12-04.jsonl#L184

[3] score=8.91 · checkpoint · 2026-12-14
    "Shipped SQLite WAL migration; p95 142ms -> 39ms."
    → channels/acme-app/checkpoints/2026-12-14.md`,
    },
    check: {
      cmd: '$ carrier check',
      out: `Deterministic Linter — 4 channels · 27 active signals
-----------------------------------------------------
✓ Duplicate active keys .......... 0
✓ Supersedes links ............... 100% valid
✓ Partition boundary isolation ... 0 leaks
✓ Projection budget (< 24k) ...... max 4,120c (17%)

! NEAR_DUPLICATE_SIGNAL (Jaccard 0.68)
  acme-app/cache/window-ms
  <-> acme-app/cache/ttl-window

! STALE_UNREVIEWED_SIGNAL (> 90 days)
  alex/training/marathon-pace
  created 2026-08-19, no reviewBy

Summary: 0 errors, 2 advisories (→ DREAM_DIGEST.md)`,
    },
    dream: {
      cmd: '$ python3 scripts/dream-scan.py --since-watermark',
      out: `Stage 1 Deterministic Pre-Filter (0 LLM tokens)
Scanned: 1,248 new Archive turns across 3 sources
Matched: 3 candidate windows (±2 turns, max ±12)

[CANDIDATE 1] trigger="lesson learned"
  source: archive://laptop/claude/2026-12-15.jsonl#L92
  "Lesson learned: always run carrier check before
   pushing shared schema migrations."

[CANDIDATE 2] trigger="do not"
  source: archive://hub/hermes/2026-12-15.jsonl#L408
  "Do not auto-merge dependency bumps on Fridays."

→ Stage 2 reviews 3 windows (~1.1k vs ~190k raw tokens)
→ Lands as provisional + surfaced in DREAM_DIGEST.md`,
    },
  };

  function initInspector() {
    const vTabs = document.getElementById('vault-tabs');
    const vPath = document.getElementById('vault-path');
    const vView = document.getElementById('vault-viewer');

    const tTabs = document.getElementById('tool-tabs');
    const tCmd = document.getElementById('tool-cmd');
    const tView = document.getElementById('tool-viewer');

    function showVault(key) {
      const cfg = VAULT_TABS[key];
      if (!cfg) return;
      vTabs.querySelectorAll('[data-vtab]').forEach((b) => {
        b.setAttribute('aria-selected', String(b.dataset.vtab === key));
      });
      vPath.textContent = cfg.path;
      vView.textContent = '';
      vView.appendChild(cfg.render());
    }

    function showTool(key) {
      const cfg = TOOL_TABS[key];
      if (!cfg) return;
      tTabs.querySelectorAll('[data-ttab]').forEach((b) => {
        b.setAttribute('aria-selected', String(b.dataset.ttab === key));
      });
      tCmd.textContent = cfg.cmd;
      tView.textContent = cfg.out;
    }

    if (vTabs) {
      vTabs.addEventListener('click', (e) => {
        const b = e.target.closest('[data-vtab]');
        if (b) showVault(b.dataset.vtab);
      });
      showVault('acme');
    }

    if (tTabs) {
      tTabs.addEventListener('click', (e) => {
        const b = e.target.closest('[data-ttab]');
        if (b) showTool(b.dataset.ttab);
      });
      showTool('check');
    }
  }

  /* =====================================================================
     06 · LONGMEMEVAL_S 470Q INTERACTIVE BAR CHART
     ===================================================================== */
  const BENCH_DATA = [
    { cat: 'knowledge-update', n: 72, hit5: 100.0, hit10: 100.0, hit20: 100.0, all10: 98.6, mrr: 0.99 },
    { cat: 'single-session-assistant', n: 56, hit5: 98.2, hit10: 100.0, hit20: 100.0, all10: 100.0, mrr: 0.95 },
    { cat: 'multi-session', n: 121, hit5: 97.5, hit10: 99.2, hit20: 100.0, all10: 84.3, mrr: 0.87 },
    { cat: 'single-session-user', n: 64, hit5: 96.9, hit10: 96.9, hit20: 98.4, all10: 96.9, mrr: 0.92 },
    { cat: 'temporal-reasoning', n: 127, hit5: 89.8, hit10: 94.5, hit20: 99.2, all10: 85.0, mrr: 0.80 },
    { cat: 'single-session-preference', n: 30, hit5: 63.3, hit10: 76.7, hit20: 93.3, all10: 76.7, mrr: 0.39, pref: true },
    { cat: 'OVERALL (ALL 470 RAW QUERIES)', n: 470, hit5: 93.6, hit10: 96.4, hit20: 99.1, all10: 89.8, mrr: 0.86, overall: true },
  ];

  function initBenchmarks() {
    const container = document.getElementById('bench-bars');
    const switcher = document.getElementById('bench-metric');
    if (!container) return;

    function render(metric) {
      container.textContent = '';
      for (const row of BENCH_DATA) {
        const val = row[metric];
        const r = createEl(
          'div',
          'bar-row' + (row.overall ? ' is-overall' : '') + (row.pref ? ' is-pref' : '')
        );
        const meta = createEl('div', 'bar-meta');
        meta.append(
          createEl('span', 'bar-cat', row.cat),
          createEl('span', 'bar-n', 'N=' + row.n + ' · MRR ' + row.mrr.toFixed(2))
        );
        const vEl = createEl('div', 'bar-val', val.toFixed(1) + '%');
        const track = createEl('div', 'bar-track');
        const fill = createEl('div', 'bar-fill');
        fill.style.width = val + '%';
        track.appendChild(fill);
        r.append(meta, vEl, track);
        container.appendChild(r);
      }
    }

    if (switcher) {
      switcher.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-metric]');
        if (!btn) return;
        switcher.querySelectorAll('[data-metric]').forEach((b) => {
          b.setAttribute('aria-pressed', String(b === btn));
        });
        render(btn.dataset.metric);
      });
    }
    render('hit10');
  }

  /* =====================================================================
     07 · INSTALL SNIPPETS + CLIPBOARD COPY
     ===================================================================== */
  const INSTALL_SNIPPETS = {
    desktop: `1. Download the 1-click bundle (macOS & Windows, requires Node 22+):
   https://github.com/Coyote-git/carrierwave/releases/latest/download/carrierwave.mcpb

2. Double-click carrierwave.mcpb (or drag into Claude Desktop -> Settings -> Extensions),
   pick your local folder (recommended: ~/CarrierWave — on macOS, avoid ~/Documents,
   ~/Desktop, and ~/Downloads so macOS TCC updates never block access), and toggle ON.

3. Paste once into Claude Desktop -> Settings -> Profile -> Personal Preferences:
   "I use CarrierWave (MCP) as my persistent memory across chats.
    At the start of a substantive chat, call carrier_directory, then carrier_open
    on the relevant channel. Lock durable decisions with carrier_lock."`,

    plugin: `# Claude Code — 1-step plugin install (wires MCP server + SKILL.md together)
/plugin install carrierwave --marketplace Coyote-git/carrierwave`,

    demo: `# Try in 3 seconds without touching your files (Node 22+, zero runtime deps)
git clone https://github.com/Coyote-git/carrierwave.git
cd carrierwave
npm install && npm run build

npm run demo    # spins up an isolated /tmp vault: open, check, query-log, search
npm run bench   # 25-case eval: Raw FTS5 (5/25) vs CarrierWave (25/25)`,

    mcp: `// Cursor / Gemini CLI (~/.gemini/settings.json) / Antigravity / Claude Code
{
  "mcpServers": {
    "carrierwave": {
      "command": "node",
      "args": ["--no-warnings", "/absolute/path/to/carrierwave/server/dist/cli.js", "mcp"]
    }
  }
}`,

    hermes: `# Hermes / OpenClaw — scoped multi-user MCP config (or use plugins/hermes-memory/carrierwave)
mcp_servers:
  carrierwave:
    command: /opt/homebrew/bin/node
    args: ["--no-warnings", "/absolute/path/to/carrierwave/server/dist/cli.js", "mcp"]
    env:
      CARRIER_ALLOWED_CHANNELS: "member-health,shared-care"
      CARRIER_WRITE_CHANNELS: "member-health"`,
  };

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const orig = btn.textContent;
      btn.textContent = 'COPIED';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = orig;
        btn.classList.remove('copied');
      }, 1400);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        const orig = btn.textContent;
        btn.textContent = 'COPIED';
        btn.classList.add('copied');
        setTimeout(() => {
          btn.textContent = orig;
          btn.classList.remove('copied');
        }, 1400);
      } catch (__) {}
      document.body.removeChild(ta);
    }
  }

  function initInstallAndCopy() {
    const tabs = document.getElementById('install-tabs');
    const code = document.getElementById('install-code');
    const copyBtn = document.getElementById('install-copy');
    let currentKey = 'desktop';

    function show(key) {
      if (!INSTALL_SNIPPETS[key]) return;
      currentKey = key;
      tabs.querySelectorAll('[data-itab]').forEach((b) => {
        b.setAttribute('aria-selected', String(b.dataset.itab === key));
      });
      code.textContent = INSTALL_SNIPPETS[key];
    }

    if (tabs) {
      tabs.addEventListener('click', (e) => {
        const b = e.target.closest('[data-itab]');
        if (b) show(b.dataset.itab);
      });
      show('desktop');
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', () => copyText(INSTALL_SNIPPETS[currentKey], copyBtn));
    }

    document.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.dataset.copy, btn));
    });
  }

  /* =====================================================================
     BOOT
     ===================================================================== */
  initHeroDither();
  initBackgroundFlow();
  initScrollReveals();
  initArchitecture();
  initInspector();
  initBenchmarks();
  initInstallAndCopy();
})();
