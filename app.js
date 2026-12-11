/**
 * Network Defense — game rules, canvas renderer, audio, input and page wiring.
 *
 * One tick flows through the module in a fixed order: step() advances waves,
 * enemies, towers and projectiles; render() paints that state; syncUI() mirrors
 * the important numbers into the DOM. Keeping simulation out of render() means
 * the speed buttons can run several ticks per frame without changing behaviour.
 * The conduit is a polyline over a 24 x 15 grid — the cells it crosses are
 * reserved so players cannot build directly on the packet path.
 *
 * @module app
 */
import { t as tr, applyStaticI18n } from './i18n.js';

applyStaticI18n();

/* ============================================================================
   0. SMALL UTILITIES
   ========================================================================== */
const $  = (id) => document.getElementById(id);
const clamp = (v,a,b) => v < a ? a : v > b ? b : v;
const lerp  = (a,b,t) => a + (b-a)*t;
const rnd   = (a,b) => a + Math.random()*(b-a);
const TAU = Math.PI*2;

/* ============================================================================
   1. AUDIO ENGINE  (tiny procedural synth, no assets)
   ========================================================================== */
const Sfx = (function(){
  let ac = null, master = null, muted = false, last = 0, budget = 0;

  function init(){
    if (ac) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      ac = new AC();
      master = ac.createGain();
      master.gain.value = 0.30;
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -18; comp.ratio.value = 12;
      master.connect(comp); comp.connect(ac.destination);
    } catch(e){ ac = null; }
  }
  function resume(){ if (ac && ac.state === 'suspended') ac.resume(); }

  function tone(o){
    if (!ac || muted) return;
    const t0 = ac.currentTime + (o.delay||0);
    const dur = o.dur || 0.09;
    const osc = ac.createOscillator(), g = ac.createGain();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(o.freq, t0);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(Math.max(20,o.to), t0 + dur);
    const vol = (o.vol == null ? 0.3 : o.vol);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002,vol), t0 + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g); g.connect(master);
    osc.start(t0); osc.stop(t0 + dur + 0.03);
  }
  function noise(o){
    if (!ac || muted) return;
    const dur = o.dur || 0.14;
    const t0 = ac.currentTime + (o.delay||0);
    const len = Math.max(1, Math.floor(ac.sampleRate * dur));
    const buf = ac.createBuffer(1, len, ac.sampleRate);
    const d = buf.getChannelData(0);
    for (let i=0;i<len;i++) d[i] = (Math.random()*2-1) * Math.pow(1 - i/len, o.decay || 2);
    const src = ac.createBufferSource(); src.buffer = buf;
    const f = ac.createBiquadFilter();
    f.type = o.filter || 'bandpass';
    f.frequency.value = o.freq || 900;
    f.Q.value = o.q || 1.1;
    const g = ac.createGain(); g.gain.value = (o.vol == null ? 0.3 : o.vol);
    src.connect(f); f.connect(g); g.connect(master);
    src.start(t0);
  }
  // rate-limited voice so 40 towers firing does not melt the mixer
  function burst(fn){
    const now = performance.now();
    if (now - last < 42) return;
    last = now;
    fn();
  }

  return {
    init, resume,
    toggle(){ muted = !muted; if (!muted) { init(); resume(); } return muted; },
    get muted(){ return muted; },
    shoot(kind){
      burst(() => {
        if (kind === 'ips')      tone({freq:340,to:90,type:'sawtooth',dur:0.16,vol:0.20});
        else if (kind === 'fw')  tone({freq:760,to:430,type:'square',dur:0.055,vol:0.075});
      });
    },
    zap(){ burst(() => noise({dur:0.05,vol:0.045,freq:2600,q:2})); },
    click(){ tone({freq:540,type:'triangle',dur:0.05,vol:0.13}); },
    kill(){ burst(() => { noise({dur:0.13,vol:0.16,freq:1500,q:.7}); tone({freq:180,to:70,type:'triangle',dur:0.1,vol:0.10}); }); },
    place(){ tone({freq:420,type:'triangle',dur:0.07,vol:0.2}); tone({freq:640,type:'triangle',dur:0.1,vol:0.18,delay:0.06}); },
    upgrade(){ [520,700,940].forEach((f,i)=>tone({freq:f,type:'triangle',dur:0.1,vol:0.18,delay:i*0.055})); },
    sell(){ tone({freq:600,to:260,type:'triangle',dur:0.16,vol:0.16}); },
    deny(){ tone({freq:150,to:110,type:'square',dur:0.12,vol:0.16}); },
    leak(){ [0,0.16].forEach(d=>tone({freq:260,to:170,type:'square',dur:0.14,vol:0.22,delay:d})); noise({dur:0.3,vol:0.14,freq:420,q:.6}); },
    wave(){ [392,523,659].forEach((f,i)=>tone({freq:f,type:'triangle',dur:0.18,vol:0.16,delay:i*0.09})); },
    clear(){ [523,659,784,1046].forEach((f,i)=>tone({freq:f,type:'sine',dur:0.22,vol:0.15,delay:i*0.08})); },
    win(){ [523,659,784,1046,1318].forEach((f,i)=>tone({freq:f,type:'triangle',dur:0.4,vol:0.16,delay:i*0.14})); },
    lose(){ [440,349,262,196].forEach((f,i)=>tone({freq:f,type:'sawtooth',dur:0.5,vol:0.14,delay:i*0.2})); },
  };
})();

/* ============================================================================
   2. BOARD GEOMETRY  (24 x 15 cells of 40px = 960 x 600)
   ========================================================================== */
const CELL = 40, COLS = 24, ROWS = 15;
const W = COLS*CELL, H = ROWS*CELL;      // 960 x 600

// Serpentine conduit: Internet (top-left) -> Corporate Database (bottom-right)
const WAYPOINTS = [
  [-1, 1], [20, 1], [20, 4], [3, 4], [3, 7],
  [20, 7], [20, 10], [3, 10], [3, 13], [24, 13]
];

const Path = (function(){
  const pts = WAYPOINTS.map(([c,r]) => ({ x: c*CELL + CELL/2, y: r*CELL + CELL/2 }));
  const segs = []; let total = 0;
  for (let i=0;i<pts.length-1;i++){
    const a = pts[i], b = pts[i+1];
    const len = Math.hypot(b.x-a.x, b.y-a.y);
    segs.push({ a, b, len, start: total, ang: Math.atan2(b.y-a.y, b.x-a.x) });
    total += len;
  }
  const cells = new Set();
  for (let i=0;i<WAYPOINTS.length-1;i++){
    let [c0,r0] = WAYPOINTS[i];
    const [c1,r1] = WAYPOINTS[i+1];
    const dc = Math.sign(c1-c0), dr = Math.sign(r1-r0);
    let c = c0, r = r0;
    cells.add(c+','+r);
    let guard = 0;
    while ((c !== c1 || r !== r1) && guard++ < 400){ c += dc; r += dr; cells.add(c+','+r); }
  }
  function posAt(d){
    if (d <= 0){ const s = segs[0]; return { x: s.a.x + Math.cos(s.ang)*d, y: s.a.y + Math.sin(s.ang)*d, ang: s.ang }; }
    for (let i=0;i<segs.length;i++){
      const s = segs[i];
      if (d <= s.start + s.len){
        const k = d - s.start;
        return { x: s.a.x + Math.cos(s.ang)*k, y: s.a.y + Math.sin(s.ang)*k, ang: s.ang };
      }
    }
    const s = segs[segs.length-1];
    return { x: s.b.x, y: s.b.y, ang: s.ang };
  }
  return { pts, segs, total, cells, posAt, leakAt: total - 46 };
})();

const SOURCE = Path.pts[0];
const DB     = Path.pts[Path.pts.length-1];

/* ============================================================================
   3. CONTENT DEFINITIONS
   ========================================================================== */
const TOWER = {
  firewall: {
    key:'1', name:tr('tower.firewall.name'), cost:60, color:'#38bdf8',
    short:tr('tower.firewall.short'),
    desc:tr('tower.firewall.desc'),
    stats:{ range:115, damage:14, rate:1.8, speed:560, splash:0, pierce:false },
    growth:{ range:9,  damage:8,  rate:0.16 },
    statLine: s => tr('stat.dmgLine', { dmg: s.damage|0, rng: s.range|0, rate: s.rate.toFixed(2) })
  },
  antivirus: {
    key:'2', name:tr('tower.antivirus.name'), cost:95, color:'#4ade80',
    short:tr('tower.antivirus.short'),
    desc:tr('tower.antivirus.desc'),
    stats:{ range:88, dps:20, rate:0, speed:0, splash:0, pierce:false },
    growth:{ range:7, dps:11 },
    statLine: s => tr('stat.dpsLine', { dps: s.dps|0, rng: s.range|0 })
  },
  ips: {
    key:'3', name:tr('tower.ips.name'), cost:150, color:'#fb923c',
    short:tr('tower.ips.short'),
    desc:tr('tower.ips.desc'),
    stats:{ range:210, damage:62, rate:0.55, speed:780, splash:34, pierce:true },
    growth:{ range:15, damage:34, rate:0.07 },
    statLine: s => tr('stat.dmgLine', { dmg: s.damage|0, rng: s.range|0, rate: s.rate.toFixed(2) })
  },
  ids: {
    key:'4', name:tr('tower.ids.name'), cost:110, color:'#a78bfa',
    short:tr('tower.ids.short'),
    desc:tr('tower.ids.desc'),
    stats:{ range:100, buffRange:0.25, buffRate:0.30 },
    growth:{ range:13, buffRange:0.08, buffRate:0.09 },
    statLine: s => tr('stat.auraLine', { rng: s.range|0, range: (s.buffRange*100)|0, rate: (s.buffRate*100)|0 })
  }
};
const TOWER_ORDER = ['firewall','antivirus','ips','ids'];
const MAX_LEVEL = 5;

const ENEMY = {
  worm: {
    name:tr('enemy.worm.name'), color:'#f472b6', tag:tr('enemy.worm.tag'),
    hp:34, speed:100, armor:0, shield:0, regen:0, reward:6, leak:2, r:8,
    desc:tr('enemy.worm.desc')
  },
  trojan: {
    name:tr('enemy.trojan.name'), color:'#fbbf24', tag:tr('enemy.trojan.tag'),
    hp:95, speed:52, armor:5, shield:0, regen:0, reward:11, leak:5, r:11,
    desc:tr('enemy.trojan.desc')
  },
  apt: {
    name:tr('enemy.apt.name'), color:'#ef4444', tag:tr('enemy.apt.tag'),
    hp:300, speed:26, armor:16, shield:70, regen:9, reward:28, leak:14, r:15,
    desc:tr('enemy.apt.desc')
  }
};
const ENEMY_ORDER = ['worm','trojan','apt'];

const TOTAL_WAVES = 20;

/* ============================================================================
   4. STATE
   ========================================================================== */
const state = {
  money: 250, health: 100, score: 0,
  wave: 0, waveActive: false, spawnQ: [], spawnT: 0, waveT: 0,
  autoWave: true, countdown: 20, countdownMax: 12,
  towers: [], enemies: [], shots: [], parts: [], floats: [], ripples: [],
  selectedType: null, selected: null, hoverCell: null,
  speed: 1, paused: false, over: false, endless: false, victory: false,
  time: 0, shake: 0, flash: 0, nextId: 1, started: false
};

/* ============================================================================
   5. CANVAS SETUP
   ========================================================================== */
const canvas = $('game');
const ctx = canvas.getContext('2d');
const board = $('board');
const stage = $('stage');
let dpr = 1, bgCache = null;

/**
 * Cache the canvas size and device pixel ratio, then resize the backing store.
 * @returns {void}
 */
function layout(){
  const r = stage.getBoundingClientRect();
  const availW = Math.max(240, r.width  - 2);
  const availH = Math.max(150, r.height - 2);
  const scale = Math.min(availW / W, availH / H);
  board.style.width  = Math.floor(W*scale) + 'px';
  board.style.height = Math.floor(H*scale) + 'px';

  dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width  = Math.round(W*dpr);
  canvas.height = Math.round(H*dpr);
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  bgCache = null;
}

/* ---- static background layer (grid + conduit), cached offscreen --------- */
/**
 * Draw the static grid and conduit once into an offscreen canvas.
 * Cached because redrawing it every frame is the most expensive operation in the render loop.
 * @returns {void}
 */
function buildBackground(){
  const c = document.createElement('canvas');
  c.width = Math.round(W*dpr); c.height = Math.round(H*dpr);
  const g = c.getContext('2d');
  g.setTransform(dpr,0,0,dpr,0,0);

  // base
  const grd = g.createLinearGradient(0,0,W,H);
  grd.addColorStop(0,'#060a13');
  grd.addColorStop(0.5,'#070d19');
  grd.addColorStop(1,'#05080f');
  g.fillStyle = grd; g.fillRect(0,0,W,H);

  // faint diagonal hatch
  g.save();
  g.globalAlpha = 0.035;
  g.strokeStyle = '#7dd3fc'; g.lineWidth = 1;
  for (let i=-H;i<W+H;i+=26){ g.beginPath(); g.moveTo(i,0); g.lineTo(i+H,H); g.stroke(); }
  g.restore();

  // grid
  g.save();
  g.strokeStyle = 'rgba(120,180,255,.075)'; g.lineWidth = 1;
  g.beginPath();
  for (let x=0;x<=COLS;x++){ g.moveTo(x*CELL+.5,0); g.lineTo(x*CELL+.5,H); }
  for (let y=0;y<=ROWS;y++){ g.moveTo(0,y*CELL+.5); g.lineTo(W,y*CELL+.5); }
  g.stroke();
  // heavier every 4
  g.strokeStyle = 'rgba(120,180,255,.13)';
  g.beginPath();
  for (let x=0;x<=COLS;x+=4){ g.moveTo(x*CELL+.5,0); g.lineTo(x*CELL+.5,H); }
  for (let y=0;y<=ROWS;y+=4){ g.moveTo(0,y*CELL+.5); g.lineTo(W,y*CELL+.5); }
  g.stroke();
  g.restore();

  // buildable-zone corner ticks
  g.save();
  g.strokeStyle = 'rgba(120,180,255,.16)'; g.lineWidth = 1;
  for (let r=0;r<ROWS;r++){
    for (let col=0;col<COLS;col++){
      if (Path.cells.has(col+','+r)) continue;
      const x = col*CELL, y = r*CELL, L = 5;
      g.beginPath();
      g.moveTo(x+3, y+3+L); g.lineTo(x+3, y+3); g.lineTo(x+3+L, y+3);
      g.stroke();
    }
  }
  g.restore();

  // conduit
  const trace = (lw, style, cap) => {
    g.lineWidth = lw; g.strokeStyle = style;
    g.lineCap = cap || 'round'; g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(Path.pts[0].x, Path.pts[0].y);
    for (let i=1;i<Path.pts.length;i++) g.lineTo(Path.pts[i].x, Path.pts[i].y);
    g.stroke();
  };
  trace(26, 'rgba(34,211,238,.045)');
  trace(18, 'rgba(34,211,238,.07)');
  trace(13, 'rgba(34,211,238,.30)');
  trace(9,  '#070d18');
  trace(9,  'rgba(34,211,238,.10)');

  // node markers
  drawSourceNode(g);
  drawDbNode(g);

  return c;
}

function drawSourceNode(g){
  const x = 14, y = SOURCE.y;
  g.save();
  g.translate(x,y);
  g.shadowColor = 'rgba(34,211,238,.9)'; g.shadowBlur = 22;
  g.fillStyle = '#08202c'; g.strokeStyle = 'rgba(34,211,238,.85)'; g.lineWidth = 1.6;
  g.beginPath();
  for (let i=0;i<6;i++){
    const a = -Math.PI/2 + i*TAU/6;
    const px = Math.cos(a)*24, py = Math.sin(a)*24;
    i ? g.lineTo(px,py) : g.moveTo(px,py);
  }
  g.closePath(); g.fill(); g.stroke();
  g.shadowBlur = 0;
  g.strokeStyle = 'rgba(34,211,238,.85)'; g.lineWidth = 1.5;
  g.beginPath(); g.ellipse(0,0,10,10,0,0,TAU); g.stroke();
  g.beginPath(); g.ellipse(0,0,10,4,0,0,TAU); g.stroke();
  g.beginPath(); g.moveTo(-10,0); g.lineTo(10,0); g.stroke();
  g.beginPath(); g.moveTo(0,-10); g.lineTo(0,10); g.stroke();
  g.font = '700 8px ui-monospace,monospace'; g.fillStyle = '#67e8f9';
  g.textAlign = 'left'; g.textBaseline = 'middle';
  g.fillText(tr('canvas.internet'), 32, 0);
  g.restore();
}

function drawDbNode(g){
  const x = DB.x - 40, y = DB.y;
  g.save();
  g.translate(x,y);
  g.shadowColor = 'rgba(74,222,128,.85)'; g.shadowBlur = 24;
  g.fillStyle = '#07231a'; g.strokeStyle = 'rgba(74,222,128,.9)'; g.lineWidth = 1.6;
  const w = 34, h = 62;
  g.beginPath();
  if (g.roundRect) g.roundRect(-w/2,-h/2,w,h,7); else g.rect(-w/2,-h/2,w,h);
  g.fill(); g.stroke();
  g.shadowBlur = 0;
  g.fillStyle = 'rgba(74,222,128,.75)';
  for (let i=0;i<4;i++) g.fillRect(-w/2+6, -h/2+8+i*14, w-12, 6);
  g.fillStyle = 'rgba(255,255,255,.5)';
  for (let i=0;i<4;i++) g.fillRect(-w/2+8, -h/2+9.5+i*14, 3, 3);
  g.font = '700 8px ui-monospace,monospace'; g.fillStyle = '#86efac';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText('DB', 0, h/2 + 12);
  g.restore();
}

/* ============================================================================
   6. TOWER MATH
   ========================================================================== */
/**
 * Read a tower stat after IDS range/rate buffs have been applied.
 * @param {Object} t - deployed tower
 * @param {string} key - stat name
 * @returns {number} effective stat value
 */
function statOf(t, key){
  const def = TOWER[t.type];
  const base = def.stats[key] || 0;
  const grow = def.growth[key] || 0;
  return base + grow * (t.level - 1);
}
function upgradeCost(t){
  return Math.round(TOWER[t.type].cost * (0.5 + 0.35 * t.level));
}
function totalInvested(t){ return t.invested; }
function sellValue(t){ return Math.floor(t.invested * 0.65); }

function recalcBuffs(){
  const ids = state.towers.filter(t => t.type === 'ids');
  for (const t of state.towers){ t.buffRange = 0; t.buffRate = 0; }
  for (const src of ids){
    const aura = statOf(src,'range');
    const sx = src.x, sy = src.y;
    for (const t of state.towers){
      if (t === src) continue;
      if (t.type === 'ids') continue;           // sensors do not daisy-chain
      const d = Math.hypot(t.x - sx, t.y - sy);
      if (d <= aura){
        t.buffRange += statOf(src,'buffRange');
        t.buffRate  += statOf(src,'buffRate');
      }
    }
  }
  for (const t of state.towers){
    t.buffRange = Math.min(t.buffRange, 1.6);
    t.buffRate  = Math.min(t.buffRate, 2.0);
    t.effRange = statOf(t,'range') * (1 + t.buffRange);
    t.effRate  = statOf(t,'rate')  * (1 + t.buffRate);
    t.effDps   = statOf(t,'dps')   * (1 + t.buffRate);
  }
}

/* ============================================================================
   7. BUILD / SELL
   ========================================================================== */
function cellKey(col,row){ return col + ',' + row; }
function towerAt(col,row){
  for (const t of state.towers) if (t.col === col && t.row === row) return t;
  return null;
}
/**
 * Check grid bounds, reserved conduit cells and occupancy.
 * @returns {boolean} true when a control may be placed here
 */
function canBuild(col,row){
  if (col < 0 || row < 0 || col >= COLS || row >= ROWS) return false;
  if (Path.cells.has(cellKey(col,row))) return false;
  if (towerAt(col,row)) return false;
  return true;
}
/**
 * Place a control, deduct bandwidth and recalculate the IDS aura.
 * @returns {boolean} true on success
 */
function build(type, col, row){
  const def = TOWER[type];
  if (!def) return false;
  if (!canBuild(col,row)){ Sfx.deny(); toast(tr('toast.cellUnavailable'), true); return false; }
  if (state.money < def.cost){ Sfx.deny(); toast(tr('toast.insufficient'), true); return false; }

  state.money -= def.cost;
  const t = {
    id: state.nextId++, type, col, row,
    x: col*CELL + CELL/2, y: row*CELL + CELL/2,
    level: 1, invested: def.cost, cd: 0, ang: -Math.PI/2,
    target: null, anim: Math.random()*10, kills: 0, dealt: 0, flash: 0,
    buffRange: 0, buffRate: 0, effRange: def.stats.range, effRate: def.stats.rate||0, effDps: def.stats.dps||0
  };
  state.towers.push(t);
  recalcBuffs();
  ripple(t.x, t.y, def.color, 46);
  burstParts(t.x, t.y, def.color, 14, 90);
  Sfx.place();
  syncUI();
  return true;
}
/**
 * Spend bandwidth to raise one tower to its next level (max 5).
 * @returns {void}
 */
function upgrade(t){
  if (t.level >= MAX_LEVEL) return;
  const c = upgradeCost(t);
  if (state.money < c){ Sfx.deny(); toast(tr('toast.insufficient'), true); return; }
  state.money -= c;
  t.invested += c;
  t.level++;
  t.flash = 1;
  recalcBuffs();
  ripple(t.x, t.y, TOWER[t.type].color, 40 + t.level*10);
  burstParts(t.x, t.y, TOWER[t.type].color, 18, 110);
  Sfx.upgrade();
  syncUI();
}
/**
 * Remove a tower and refund 65% of the total bandwidth invested.
 * @returns {void}
 */
function sell(t){
  const v = sellValue(t);
  state.money += v;
  state.towers.splice(state.towers.indexOf(t),1);
  if (state.selected === t) state.selected = null;
  recalcBuffs();
  floatText(t.x, t.y, '+'+v, '#fbbf24');
  burstParts(t.x, t.y, '#fbbf24', 12, 80);
  Sfx.sell();
  syncUI();
}

/* ============================================================================
   8. FX HELPERS
   ========================================================================== */
function burstParts(x,y,color,n,spd){
  if (state.parts.length > 900) return;
  for (let i=0;i<n;i++){
    const a = Math.random()*TAU, s = rnd(spd*0.25, spd);
    state.parts.push({ x, y, vx:Math.cos(a)*s, vy:Math.sin(a)*s,
      life:rnd(0.28,0.7), max:0.7, color, size:rnd(1.2,2.8) });
  }
}
function floatText(x,y,text,color,size){
  state.floats.push({ x, y, text, color, life:0.95, max:0.95, size:size||11 });
}
function ripple(x,y,color,r){ state.ripples.push({ x, y, r:6, max:r, color, life:0.45, maxLife:0.45 }); }

/* ============================================================================
   9. ENEMY SPAWNING + WAVES
   ========================================================================== */
function hpScale(n){ return 1 + (n-1)*0.43 + Math.pow(n-1,2)*0.12; }
function rewardScale(n){ return 1 + (n-1)*0.045; }

/**
 * Build the spawn queue for a wave. Boss cores only appear on later waves.
 * @param {number} n - wave number, 1-based
 * @returns {Array<{type: string, boss: boolean}>} spawn order
 */
function buildWave(n){
  const q = [];
  const worms = 5 + Math.round(n*1.6);
  const wGap  = Math.max(0.22, 0.62 - n*0.018);
  for (let i=0;i<worms;i++) q.push({ type:'worm', t: i*wGap });

  if (n >= 2){
    const tro = 2 + Math.round(n*1.0);
    const tGap = Math.max(0.42, 1.05 - n*0.022);
    for (let i=0;i<tro;i++) q.push({ type:'trojan', t: 2.4 + i*tGap });
  }
  if (n >= 4){
    const apt = 1 + Math.floor(n/1.75);
    for (let i=0;i<apt;i++) q.push({ type:'apt', t: 4 + i*1.6 });
  }
  if (n % 10 === 0) q.push({ type:'apt', t: 6, boss:true });

  q.sort((a,b) => a.t - b.t);
  return q;
}
function waveComposition(n){
  const q = buildWave(n);
  const map = new Map();
  for (const e of q){
    const k = e.boss ? 'apt' : e.type;
    map.set(k, (map.get(k)||0) + (e.boss ? 1 : 1));
  }
  return map;
}
/**
 * Begin the next queued wave and announce it to screen readers.
 * @returns {void}
 */
function startWave(){
  if (state.over || state.waveActive) return;
  state.wave++;
  if (state.wave > TOTAL_WAVES && !state.endless){ state.wave = TOTAL_WAVES; }
  state.waveActive = true;
  state.spawnQ = buildWave(state.wave);
  state.waveTotal = state.spawnQ.length;
  state.spawnT = 0;
  state.waveT = 0;
  state.started = true;
  state.selected = null;
  Sfx.wave();
  toast(tr('toast.wave', { wave: state.wave }), false, tr('toast.threatsInbound'));
  announce(tr('sr.waveIncoming', {
    wave: state.wave, count: state.spawnQ.length,
    money: Math.floor(state.money), health: Math.ceil(state.health)
  }));
  syncUI();
}
function spawnEnemy(type, boss){
  const def = ENEMY[type];
  const n = state.wave;
  const hpMul = hpScale(n);
  const bossMul = boss ? 6 : 1;
  const e = {
    id: state.nextId++,
    type, boss: !!boss,
    dist: 0, x: Path.pts[0].x, y: Path.pts[0].y, ang: 0,
    hp: def.hp * hpMul * bossMul,
    maxHp: def.hp * hpMul * bossMul,
    shield: def.shield * hpMul * 0.75 * bossMul,
    maxShield: def.shield * hpMul * 0.75 * bossMul,
    armor: def.armor,
    speed: def.speed * (boss ? 0.8 : 1),
    baseSpeed: def.speed * (boss ? 0.8 : 1),
    reward: Math.round(def.reward * rewardScale(n) * (boss ? 6 : 1)),
    leak: def.leak * (boss ? 3 : 1),
    r: def.r * (boss ? 1.85 : 1),
    slowT: 0, slowF: 1, exposure: 0, noHitT: 0, hitFlash: 0,
    scale: boss ? 1.85 : 1, born: state.time, wob: Math.random()*TAU
  };
  state.enemies.push(e);
}

function updateWaves(dt){
  if (!state.waveActive) return;

  state.spawnT += dt;
  while (state.spawnQ.length && state.spawnQ[0].t <= state.spawnT){
    const s = state.spawnQ.shift();
    spawnEnemy(s.type, s.boss);
  }
  state.waveT += dt;

  if (!state.spawnQ.length && !state.enemies.length){
    // wave cleared
    state.waveActive = false;
    const bonus = 30 + state.wave*8;
    state.money += bonus;
    state.score += 100 * state.wave;
    floatText(W/2, H/2 - 40, tr('toast.waveClear', { bonus: bonus }), '#4ade80', 14);
    Sfx.clear();
    announce(tr('sr.waveCleared', {
    wave: state.wave, bonus: bonus, health: Math.ceil(state.health)
  }));
    if (!state.endless && state.wave >= TOTAL_WAVES){ win(); return; }
    state.countdown = state.countdownMax;
    if (state.autoWave) toast(tr('toast.waveSoon', { wave: state.wave+1, secs: Math.ceil(state.countdown) }), false);
    syncUI();
  }
}

function updateCountdown(dt){
  if (state.waveActive || state.over) return;
  if (!state.autoWave) return;
  state.countdown -= dt;
  if (state.countdown <= 0) startWave();
}

/* ============================================================================
   10. COMBAT
   ========================================================================== */
function findTarget(t){
  let best = null, bestD = -1;
  const R = t.effRange;
  for (const e of state.enemies){
    const d = Math.hypot(e.x - t.x, e.y - t.y);
    if (d > R) continue;
    if (e.dist > bestD){ bestD = e.dist; best = e; }
  }
  return best;
}

/**
 * Apply armour/shield rules to one hit and award credit for kills.
 * @param {Object} e - target enemy
 * @param {number} amount - raw damage
 * @param {boolean} pierce - bypass armour and shields (IPS)
 * @param {Object} tower - attacker, for kill credit
 * @returns {void}
 */
function applyDamage(e, amount, pierce, tower){
  if (e.dead) return 0;
  let dmg = amount * (1 + 0.13 * e.exposure);
  let dealt = 0;

  if (!pierce && e.shield > 0){
    const s = Math.min(e.shield, dmg);
    e.shield -= s; dmg -= s; dealt += s;
  }
  if (dmg > 0){
    const red = pierce ? 0 : e.armor / (e.armor + 30);
    const real = dmg * (1 - red);
    e.hp -= real; dealt += real;
  }
  e.noHitT = 0;
  e.hitFlash = 1;
  if (tower) tower.dealt += dealt;
  if (e.hp <= 0) killEnemy(e, tower);
  return dealt;
}

function killEnemy(e, tower){
  if (e.dead) return;
  e.dead = true;
  state.money += e.reward;
  state.score += e.reward * 2;
  floatText(e.x, e.y, '+'+e.reward, '#fbbf24', e.boss ? 15 : 11);
  burstParts(e.x, e.y, ENEMY[e.type].color, e.boss ? 42 : 14, e.boss ? 200 : 120);
  ripple(e.x, e.y, ENEMY[e.type].color, e.boss ? 90 : 34);
  if (tower) tower.kills++;
  if (e.boss){ state.shake = Math.max(state.shake, 9); toast(tr('toast.aptDown'), false, tr('toast.aptDownSub')); }
  Sfx.kill();
}

function leak(e){
  if (e.dead) return;
  e.dead = true;
  state.health -= e.leak;
  state.shake = Math.max(state.shake, 6 + e.leak*0.4);
  state.flash = 0.35;
  floatText(DB.x - 60, DB.y - 30, '-' + e.leak + ' HP', '#ef4444', 13);
  burstParts(DB.x - 40, DB.y, '#ef4444', 18, 130);
  Sfx.leak();
  announce(tr('sr.leak', { health: Math.max(0, Math.ceil(state.health)) }));
  if (state.health <= 0){ state.health = 0; lose(); }
}

function updateEnemies(dt){
  for (let i=state.enemies.length-1;i>=0;i--){
    const e = state.enemies[i];
    if (e.dead){ state.enemies.splice(i,1); continue; }

    e.hitFlash = Math.max(0, e.hitFlash - dt*5);
    e.noHitT += dt;
    e.wob += dt*6;

    // exposure decay
    e.exposure = Math.max(0, e.exposure - dt*1.7);

    // slow
    if (e.slowT > 0){ e.slowT -= dt; if (e.slowT <= 0) e.slowF = 1; }

    // shield regen
    if (e.maxShield > 0 && e.noHitT > 2.5 && e.shield < e.maxShield){
      e.shield = Math.min(e.maxShield, e.shield + ENEMY[e.type].regen * dt);
    }

    e.dist += e.baseSpeed * e.slowF * dt;
    const p = Path.posAt(e.dist);
    e.x = p.x; e.y = p.y; e.ang = p.ang;

    if (e.dist >= Path.leakAt){ leak(e); state.enemies.splice(i,1); continue; }
  }
}

function updateTowers(dt){
  for (const t of state.towers){
    t.anim += dt;
    t.flash = Math.max(0, t.flash - dt*2.5);
    const def = TOWER[t.type];

    if (t.type === 'ids') continue;                 // support tower: no weapon

    if (t.type === 'antivirus'){
      // continuous beam
      if (!t.target || t.target.dead || Math.hypot(t.target.x-t.x, t.target.y-t.y) > t.effRange){
        t.target = findTarget(t);
      }
      if (t.target){
        t.ang = Math.atan2(t.target.y - t.y, t.target.x - t.x);
        applyDamage(t.target, t.effDps * dt, false, t);
        t.target.exposure = Math.min(5, t.target.exposure + dt*2.6);
        if (Math.random() < dt*22) Sfx.zap();
        if (Math.random() < dt*30)
          state.parts.push({ x:t.target.x + rnd(-6,6), y:t.target.y + rnd(-6,6), vx:rnd(-40,40), vy:rnd(-60,0),
            life:0.3, max:0.3, color:'#4ade80', size:rnd(1,2.2) });
      }
      continue;
    }

    // projectile towers
    t.cd -= dt;
    if (!t.target || t.target.dead || Math.hypot(t.target.x-t.x, t.target.y-t.y) > t.effRange*1.12){
      t.target = findTarget(t);
    }
    if (t.target){
      const want = Math.atan2(t.target.y - t.y, t.target.x - t.x);
      let diff = ((want - t.ang + Math.PI*3) % TAU) - Math.PI;
      t.ang += diff * Math.min(1, dt*12);
      if (t.cd <= 0 && Math.abs(diff) < 0.45){
        t.cd = 1 / Math.max(0.05, t.effRate);
        fireShot(t);
      }
    }
    if (t.cd < 0) t.cd = 0;
  }
}

function fireShot(t){
  const def = TOWER[t.type];
  const s = statOf(t,'damage');
  const spd = def.stats.speed;
  const muzzle = 13;
  const x = t.x + Math.cos(t.ang)*muzzle;
  const y = t.y + Math.sin(t.ang)*muzzle;
  state.shots.push({
    x, y, tx: t.x, ty: t.y, ang: t.ang,
    speed: spd, damage: s, splash: def.stats.splash,
    pierce: !!def.stats.pierce, color: def.color, type: t.type,
    target: t.target, life: 2.2, tower: t,
    px: x, py: y
  });
  burstParts(x, y, def.color, 3, 60);
  Sfx.shoot(t.type === 'ips' ? 'ips' : 'fw');
}

function updateShots(dt){
  for (let i=state.shots.length-1;i>=0;i--){
    const p = state.shots[i];
    p.life -= dt;
    if (p.life <= 0){ state.shots.splice(i,1); continue; }

    let tx, ty;
    if (p.target && !p.target.dead){ tx = p.target.x; ty = p.target.y; }
    else { tx = p.x + Math.cos(p.ang)*400; ty = p.y + Math.sin(p.ang)*400; }

    const dx = tx - p.x, dy = ty - p.y;
    const d = Math.hypot(dx,dy) || 1;
    const step = p.speed * dt;
    p.px = p.x; p.py = p.y;

    if (d <= step + 3){
      // impact
      if (p.splash > 0){
        for (const e of state.enemies){
          if (e.dead) continue;
          if (Math.hypot(e.x - tx, e.y - ty) <= p.splash){
            applyDamage(e, p.damage, p.pierce, p.tower);
            // Deterministic slow. This used to be a 50% coin-flip for APTs, which made
            // outcomes unlearnable for the player and made balance measurements
            // irreproducible. Heavy packets now shrug off most of the drag instead.
            if (e.type === 'apt'){ e.slowF = 0.8; e.slowT = 0.6; }
            else { e.slowF = 0.6; e.slowT = 1.2; }
          }
        }
        ripple(tx, ty, p.color, p.splash);
        burstParts(tx, ty, p.color, 16, 170);
      } else if (p.target && !p.target.dead){
        applyDamage(p.target, p.damage, p.pierce, p.tower);
        burstParts(tx, ty, p.color, 5, 90);
      }
      state.shots.splice(i,1);
      continue;
    }

    p.ang = Math.atan2(dy,dx);
    p.x += (dx/d)*step;
    p.y += (dy/d)*step;
  }
}

function updateFx(dt){
  for (let i=state.parts.length-1;i>=0;i--){
    const p = state.parts[i];
    p.life -= dt;
    if (p.life <= 0){ state.parts.splice(i,1); continue; }
    p.x += p.vx*dt; p.y += p.vy*dt;
    p.vx *= 0.93; p.vy *= 0.93;
  }
  for (let i=state.floats.length-1;i>=0;i--){
    const f = state.floats[i];
    f.life -= dt;
    if (f.life <= 0){ state.floats.splice(i,1); continue; }
    f.y -= 26*dt;
  }
  for (let i=state.ripples.length-1;i>=0;i--){
    const r = state.ripples[i];
    r.life -= dt;
    if (r.life <= 0){ state.ripples.splice(i,1); continue; }
    r.r = lerp(6, r.max, 1 - r.life/r.maxLife);
  }
  state.shake = Math.max(0, state.shake - dt*26);
  state.flash = Math.max(0, state.flash - dt*2.2);
}

/* ============================================================================
   11. GAME LOOP
   ========================================================================== */
/**
 * Advance one fixed simulation tick. All gameplay state changes happen here,
 * never inside render(), so simulation speed can be changed safely.
 * @param {number} dt - seconds
 */
function step(dt){
  // Once the run is decided nothing may advance. Without this, a packet that zeroes
  // the database on the final wave still lets the wave-clear branch fire on the next
  // frame and overwrite the defeat screen with a victory.
  if (state.over) return;
  state.time += dt;
  updateCountdown(dt);
  updateWaves(dt);
  updateEnemies(dt);
  updateTowers(dt);
  updateShots(dt);
  updateFx(dt);
}

let lastT = 0, acc = 0;
function frame(now){
  requestAnimationFrame(frame);
  if (!lastT) lastT = now;
  let dt = (now - lastT) / 1000;
  lastT = now;
  if (dt > 0.25) dt = 0.25;

  if (!state.paused && !state.over && state.speed > 0){
    const steps = state.speed;
    for (let i=0;i<steps;i++) step(Math.min(dt, 1/45));
  } else {
    updateFx(Math.min(dt, 1/45));
  }

  // throttled HUD refresh (countdown + resource readouts)
  uiAcc += dt;
  if (uiAcc > 0.1){ uiAcc = 0; syncUI(true); }

  render();
}

/* ---- cached radial glow sprites (far cheaper than per-draw shadowBlur) --- */
const glowCache = new Map();
function hexA(hex, a){
  const n = parseInt(hex.slice(1), 16);
  return 'rgba(' + ((n>>16)&255) + ',' + ((n>>8)&255) + ',' + (n&255) + ',' + a + ')';
}
function glowSprite(color, size){
  const key = color + '|' + size;
  let c = glowCache.get(key);
  if (c) return c;
  c = document.createElement('canvas');
  c.width = c.height = size*2;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(size, size, 0, size, size, size);
  grd.addColorStop(0,    hexA(color, 0.50));
  grd.addColorStop(0.42, hexA(color, 0.16));
  grd.addColorStop(1,    hexA(color, 0));
  g.fillStyle = grd;
  g.fillRect(0, 0, size*2, size*2);
  glowCache.set(key, c);
  return c;
}
function drawGlow(color, x, y, size, alpha){
  const s = glowSprite(color, size);
  if (alpha != null && alpha < 1){
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(s, x - size, y - size);
    ctx.restore();
  } else {
    ctx.drawImage(s, x - size, y - size);
  }
}

/* ============================================================================
   12. RENDER
   ========================================================================== */
/**
 * Paint one frame: cached background, flow, towers, enemies, effects and HUD overlays.
 * @returns {void}
 */
function render(){
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,W,H);

  ctx.save();
  if (state.shake > 0.1){
    ctx.translate(rnd(-state.shake,state.shake)*0.5, rnd(-state.shake,state.shake)*0.5);
  }

  if (!bgCache) bgCache = buildBackground();
  ctx.drawImage(bgCache, 0, 0, W, H);

  drawFlow();
  drawRipples();
  drawPlacement();
  drawAuras();
  drawTowers();
  drawEnemies();
  drawShots();
  drawParts();
  drawFloats();
  drawWaveProgress();

  ctx.restore();

  if (state.flash > 0.001){
    ctx.fillStyle = 'rgba(239,68,68,' + (state.flash*0.30).toFixed(3) + ')';
    ctx.fillRect(0,0,W,H);
  }

  if (state.paused && !state.over){
    ctx.save();
    ctx.fillStyle = 'rgba(4,7,14,.55)';
    ctx.fillRect(0,0,W,H);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '800 30px ui-monospace,monospace';
    ctx.fillStyle = '#a5f3fc';
    ctx.fillText(tr('toast.paused'), W/2, H/2 - 8);
    ctx.font = '600 11px ui-monospace,monospace';
    ctx.fillStyle = '#7b8db1';
    ctx.fillText(tr('canvas.resumeHint'), W/2, H/2 + 24);
    ctx.restore();
  }
}

function drawFlow(){
  const off = (state.time * 90) % 26;
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(Path.pts[0].x, Path.pts[0].y);
  for (let i=1;i<Path.pts.length;i++) ctx.lineTo(Path.pts[i].x, Path.pts[i].y);
  ctx.setLineDash([9, 17]);
  ctx.lineDashOffset = -off;
  // wide soft pass + narrow bright pass instead of a shadowBlur stroke
  ctx.strokeStyle = 'rgba(34,211,238,.13)'; ctx.lineWidth = 7; ctx.stroke();
  ctx.strokeStyle = 'rgba(34,211,238,.55)'; ctx.lineWidth = 2.2; ctx.stroke();
  ctx.restore();

  // ambient packets drifting along the conduit
  ctx.save();
  ctx.fillStyle = '#67e8f9';
  for (let i=0;i<14;i++){
    const d = ((state.time*120 + i*Path.total/14) % Path.total);
    const p = Path.posAt(d);
    ctx.globalAlpha = 0.20 + 0.16*Math.sin(state.time*3 + i);
    ctx.fillRect(p.x-1.5, p.y-1.5, 3, 3);
  }
  ctx.restore();
}

function drawRipples(){
  ctx.save();
  for (const r of state.ripples){
    ctx.globalAlpha = Math.max(0, r.life / r.maxLife) * 0.55;
    ctx.strokeStyle = r.color; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(r.x, r.y, r.r, 0, TAU); ctx.stroke();
  }
  ctx.restore();
}

function drawPlacement(){
  const hc = state.hoverCell;
  if (!hc || !state.selectedType || state.over) return;
  const def = TOWER[state.selectedType];
  const ok = canBuild(hc.col, hc.row) && state.money >= def.cost;
  const x = hc.col*CELL + CELL/2, y = hc.row*CELL + CELL/2;

  ctx.save();
  ctx.globalAlpha = 0.9;
  // range preview — outline first, only a whisper of fill
  ctx.strokeStyle = ok ? def.color : '#ef4444';
  ctx.globalAlpha = 0.5; ctx.lineWidth = 1.3;
  ctx.setLineDash([7,7]); ctx.lineDashOffset = -state.time*22;
  ctx.beginPath(); ctx.arc(x, y, def.stats.range, 0, TAU); ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 0.04;
  ctx.fillStyle = ok ? def.color : '#ef4444';
  ctx.beginPath(); ctx.arc(x, y, def.stats.range, 0, TAU); ctx.fill();

  // cell
  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = ok ? def.color : '#ef4444';
  ctx.lineWidth = 1.6;
  ctx.strokeRect(hc.col*CELL + 2.5, hc.row*CELL + 2.5, CELL-5, CELL-5);
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = ok ? def.color : '#ef4444';
  ctx.fillRect(hc.col*CELL + 2.5, hc.row*CELL + 2.5, CELL-5, CELL-5);

  // ghost tower
  ctx.globalAlpha = 0.55;
  drawTowerShape(ctx, def.color, state.selectedType, x, y, state.time*2);
  ctx.restore();
}

function drawAuras(){
  ctx.save();
  for (const t of state.towers){
    if (t.type === 'ids'){
      const a = statOf(t,'range');
      const pulse = 0.5 + 0.5*Math.sin(state.time*2 + t.anim);
      ctx.globalAlpha = 0.030 + pulse*0.030;
      ctx.fillStyle = '#a78bfa';
      ctx.beginPath(); ctx.arc(t.x, t.y, a, 0, TAU); ctx.fill();
      ctx.globalAlpha = 0.14 + pulse*0.10;
      ctx.strokeStyle = '#a78bfa'; ctx.lineWidth = 1;
      ctx.setLineDash([4,7]); ctx.lineDashOffset = state.time*12;
      ctx.beginPath(); ctx.arc(t.x, t.y, a, 0, TAU); ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  const sel = state.selected;
  if (sel){
    ctx.globalAlpha = 0.035;
    ctx.fillStyle = TOWER[sel.type].color;
    ctx.beginPath(); ctx.arc(sel.x, sel.y, sel.effRange, 0, TAU); ctx.fill();
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = TOWER[sel.type].color; ctx.lineWidth = 1.3;
    ctx.setLineDash([7,6]); ctx.lineDashOffset = -state.time*26;
    ctx.beginPath(); ctx.arc(sel.x, sel.y, sel.effRange, 0, TAU); ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();
}

function drawTowers(){
  for (const t of state.towers){
    const def = TOWER[t.type];

    // soft glow (cached sprite, no per-draw blur)
    drawGlow(def.color, t.x, t.y, 24);

    // platform
    ctx.save();
    ctx.translate(t.x, t.y);
    ctx.fillStyle = 'rgba(6,12,22,.92)';
    ctx.strokeStyle = 'rgba(120,180,255,.22)';
    ctx.lineWidth = 1;
    const s = CELL-8;
    if (ctx.roundRect){ ctx.beginPath(); ctx.roundRect(-s/2,-s/2,s,s,7); ctx.fill(); ctx.stroke(); }
    else { ctx.fillRect(-s/2,-s/2,s,s); ctx.strokeRect(-s/2,-s/2,s,s); }

    if (t.flash > 0){
      ctx.globalAlpha = t.flash*0.6;
      ctx.fillStyle = def.color;
      ctx.fillRect(-s/2,-s/2,s,s);
      ctx.globalAlpha = 1;
    }
    ctx.restore();

    // IDS link lines to buffed neighbours
    if (t.type === 'ids'){
      ctx.save();
      ctx.globalAlpha = 0.30;
      ctx.strokeStyle = '#a78bfa'; ctx.lineWidth = 1;
      ctx.beginPath();
      for (const o of state.towers){
        if (o === t || o.type === 'ids') continue;
        if (o.buffRange > 0 && Math.hypot(o.x-t.x,o.y-t.y) <= statOf(t,'range')){
          ctx.moveTo(t.x,t.y); ctx.lineTo(o.x,o.y);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    drawTowerShape(ctx, def.color, t.type, t.x, t.y, t.anim);

    // level pips
    ctx.save();
    ctx.translate(t.x, t.y);
    for (let i=0;i<MAX_LEVEL;i++){
      ctx.fillStyle = i < t.level ? def.color : 'rgba(255,255,255,.10)';
      ctx.fillRect(-8 + i*4, s/2 - 5, 3, 2.4);
    }
    if (t.buffRange > 0 || t.buffRate > 0){
      ctx.fillStyle = '#a78bfa';
      ctx.beginPath(); ctx.moveTo(-s/2+4, -s/2+7); ctx.lineTo(-s/2+9, -s/2+4); ctx.lineTo(-s/2+4, -s/2+1);
      ctx.closePath(); ctx.fill();
    }
    ctx.restore();
  }
}

function drawTowerShape(g, color, type, x, y, anim){
  g.save();
  g.translate(x,y);

  if (type === 'firewall'){
    // shield
    g.strokeStyle = color; g.lineWidth = 1.8; g.fillStyle = 'rgba(10,32,48,.9)';
    g.beginPath();
    g.moveTo(0,-10); g.lineTo(9,-6); g.lineTo(9,2);
    g.quadraticCurveTo(9,9, 0,12);
    g.quadraticCurveTo(-9,9, -9,2);
    g.lineTo(-9,-6); g.closePath();
    g.fill(); g.stroke();
    g.lineWidth = 1; g.globalAlpha = 0.75;
    g.beginPath();
    g.moveTo(-9,-1); g.lineTo(9,-1);
    g.moveTo(0,-6); g.lineTo(0,11);
    g.moveTo(-9,-6); g.lineTo(9,-6);
    g.stroke();
  }
  else if (type === 'antivirus'){
    g.fillStyle = 'rgba(8,34,22,.9)';
    g.strokeStyle = color; g.lineWidth = 1.8;
    g.beginPath(); g.arc(0,0,10.5,0,TAU); g.fill(); g.stroke();
    g.beginPath(); g.arc(0,0,6.5,0,TAU); g.stroke();
    // rotating scan sweep
    const a = anim*2.4;
    g.globalAlpha = 0.85; g.lineWidth = 2;
    g.beginPath(); g.moveTo(0,0);
    g.lineTo(Math.cos(a)*10, Math.sin(a)*10); g.stroke();
    g.globalAlpha = 0.5; g.lineWidth = 1;
    g.beginPath(); g.moveTo(0,0);
    g.lineTo(Math.cos(a+2.1)*10, Math.sin(a+2.1)*10); g.stroke();
    // cross
    g.globalAlpha = 0.9; g.lineWidth = 2.2;
    g.beginPath(); g.moveTo(-3.5,0); g.lineTo(3.5,0); g.moveTo(0,-3.5); g.lineTo(0,3.5); g.stroke();
  }
  else if (type === 'ips'){
    g.rotate(anim*0.5);
    g.fillStyle = 'rgba(48,26,8,.9)';
    g.strokeStyle = color; g.lineWidth = 1.8;
    g.beginPath();
    for (let i=0;i<3;i++){
      const a = -Math.PI/2 + i*TAU/3;
      const px = Math.cos(a)*11, py = Math.sin(a)*11;
      i ? g.lineTo(px,py) : g.moveTo(px,py);
    }
    g.closePath(); g.fill(); g.stroke();
    g.rotate(-anim*1.6);
    g.lineWidth = 1.4; g.globalAlpha = 0.9;
    g.beginPath(); g.arc(0,0,5.2,0,Math.PI*1.5); g.stroke();
    g.beginPath(); g.arc(0,0,2.2,0,TAU); g.fillStyle = color; g.fill();
  }
  else if (type === 'ids'){
    const pulse = 0.5 + 0.5*Math.sin(anim*3);
    g.strokeStyle = color; g.lineWidth = 1.8; g.fillStyle = 'rgba(28,18,52,.9)';
    g.beginPath();
    g.moveTo(0,-11); g.lineTo(10,0); g.lineTo(0,11); g.lineTo(-10,0);
    g.closePath(); g.fill(); g.stroke();
    g.globalAlpha = 0.35 + pulse*0.5;
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(0,-5); g.lineTo(5,0); g.lineTo(0,5); g.lineTo(-5,0); g.closePath(); g.stroke();
    g.beginPath(); g.arc(0,0, 2 + pulse*1.6, 0, TAU);
    g.fillStyle = color; g.fill();
  }
  g.restore();
}

function drawEnemies(){
  for (const e of state.enemies){
    const def = ENEMY[e.type];
    const r = e.r;

    // soft glow (cached sprite, no per-draw blur)
    drawGlow(def.color, e.x, e.y, e.boss ? 30 : Math.round(e.r*1.55), 0.62);

    ctx.save();
    ctx.translate(e.x, e.y);

    // exposure halo
    if (e.exposure > 0.1){
      ctx.globalAlpha = Math.min(0.5, e.exposure*0.13);
      ctx.fillStyle = '#4ade80';
      ctx.beginPath(); ctx.arc(0,0,r+6,0,TAU); ctx.fill();
      ctx.globalAlpha = 1;
    }

    // shield
    if (e.shield > 0 && e.maxShield > 0){
      const p = e.shield / e.maxShield;
      ctx.save();
      ctx.rotate(e.wob*0.5);
      ctx.strokeStyle = 'rgba(96,165,250,' + (0.35 + p*0.5) + ')';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(0,0,r+4.5, -Math.PI/2, -Math.PI/2 + TAU*p); ctx.stroke();
      ctx.restore();
    }

    ctx.rotate(e.ang);
    const hit = e.hitFlash;
    const fill = hit > 0.05 ? '#ffffff' : def.color;

    if (e.type === 'worm'){
      ctx.fillStyle = hit>0.05 ? '#fff' : 'rgba(244,114,182,.28)';
      ctx.strokeStyle = fill; ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(r+2,0); ctx.lineTo(-r*0.7, r*0.85); ctx.lineTo(-r*0.2, 0); ctx.lineTo(-r*0.7, -r*0.85);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.globalAlpha = 0.45;
      ctx.beginPath(); ctx.arc(-r*1.5, 0, r*0.35, 0, TAU); ctx.fillStyle = def.color; ctx.fill();
      ctx.beginPath(); ctx.arc(-r*2.4, 0, r*0.22, 0, TAU); ctx.fill();
    }
    else if (e.type === 'trojan'){
      ctx.fillStyle = hit>0.05 ? '#fff' : 'rgba(251,191,36,.24)';
      ctx.strokeStyle = fill; ctx.lineWidth = 1.8;
      ctx.beginPath();
      for (let i=0;i<6;i++){
        const a = i*TAU/6;
        const px = Math.cos(a)*r, py = Math.sin(a)*r;
        i ? ctx.lineTo(px,py) : ctx.moveTo(px,py);
      }
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.rotate(-e.wob*0.8);
      ctx.strokeStyle = fill; ctx.lineWidth = 1.4;
      ctx.strokeRect(-r*0.42, -r*0.42, r*0.84, r*0.84);
      ctx.beginPath(); ctx.arc(0,0, r*0.2, 0, TAU); ctx.fillStyle = fill; ctx.fill();
    }
    else {
      ctx.fillStyle = hit>0.05 ? '#fff' : 'rgba(239,68,68,.24)';
      ctx.strokeStyle = fill; ctx.lineWidth = 2.2;
      ctx.beginPath();
      for (let i=0;i<8;i++){
        const a = i*TAU/8 + Math.PI/8;
        const px = Math.cos(a)*r, py = Math.sin(a)*r;
        i ? ctx.lineTo(px,py) : ctx.moveTo(px,py);
      }
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath();
      for (let i=0;i<8;i++){
        const a = i*TAU/8 + Math.PI/8;
        ctx.moveTo(Math.cos(a)*r*0.55, Math.sin(a)*r*0.55);
        ctx.lineTo(Math.cos(a)*r*0.92, Math.sin(a)*r*0.92);
      }
      ctx.lineWidth = 1.2; ctx.globalAlpha = 0.8; ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.rotate(e.wob*0.4);
      ctx.beginPath(); ctx.arc(0,0, r*0.3, 0, TAU);
      ctx.fillStyle = fill; ctx.fill();
    }
    ctx.restore();

    // hp bar
    const showBar = e.hp < e.maxHp - 0.5 || e.shield < e.maxShield - 0.5;
    if (showBar){
      const bw = Math.max(20, r*2.6), bh = 3.2;
      const bx = e.x - bw/2, by = e.y - r - 11;
      ctx.save();
      ctx.fillStyle = 'rgba(0,0,0,.62)';
      ctx.fillRect(bx-1, by-1, bw+2, bh+2);
      const hpP = clamp(e.hp/e.maxHp, 0, 1);
      ctx.fillStyle = hpP > 0.55 ? '#4ade80' : hpP > 0.25 ? '#fbbf24' : '#ef4444';
      ctx.fillRect(bx, by, bw*hpP, bh);
      if (e.maxShield > 0){
        const sp = clamp(e.shield/e.maxShield, 0, 1);
        ctx.fillStyle = '#60a5fa';
        ctx.fillRect(bx, by - 3.2, bw*sp, 2);
      }
      ctx.restore();
    }
    if (e.boss){
      ctx.save();
      ctx.font = '700 8px ui-monospace,monospace';
      ctx.fillStyle = '#fca5a5'; ctx.textAlign = 'center';
      ctx.fillText(tr('canvas.core'), e.x, e.y - r - 18);
      ctx.restore();
    }
  }
}

function drawShots(){
  ctx.save();
  ctx.lineCap = 'round';
  for (const p of state.shots){
    const tailLen = p.type === 'ips' ? 26 : 14;
    const x1 = p.x - Math.cos(p.ang)*tailLen, y1 = p.y - Math.sin(p.ang)*tailLen;
    // soft wide pass then bright core (no shadowBlur)
    ctx.strokeStyle = hexA(p.color, 0.22);
    ctx.lineWidth = p.type === 'ips' ? 8 : 5;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(p.x, p.y); ctx.stroke();
    ctx.strokeStyle = p.color;
    ctx.lineWidth = p.type === 'ips' ? 3.2 : 2.2;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(p.x, p.y); ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(p.x, p.y, p.type === 'ips' ? 2.6 : 1.8, 0, TAU); ctx.fill();
  }
  // antivirus beams
  for (const t of state.towers){
    if (t.type !== 'antivirus' || !t.target || t.target.dead) continue;
    const e = t.target;
    ctx.save();
    ctx.strokeStyle = 'rgba(74,222,128,.16)';
    ctx.lineWidth = 6;
    ctx.beginPath(); ctx.moveTo(t.x, t.y); ctx.lineTo(e.x, e.y); ctx.stroke();
    ctx.strokeStyle = 'rgba(74,222,128,.85)';
    ctx.lineWidth = 1.6 + Math.sin(state.time*30 + t.anim)*0.5;
    const mx = (t.x + e.x)/2 + Math.sin(state.time*9 + t.anim)*7;
    const my = (t.y + e.y)/2 + Math.cos(state.time*11 + t.anim)*7;
    ctx.beginPath(); ctx.moveTo(t.x, t.y);
    ctx.quadraticCurveTo(mx, my, e.x, e.y);
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

function drawParts(){
  ctx.save();
  for (const p of state.parts){
    const a = clamp(p.life / p.max, 0, 1);
    ctx.globalAlpha = a;
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x - p.size/2, p.y - p.size/2, p.size, p.size);
  }
  ctx.restore();
}

function drawFloats(){
  ctx.save();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const f of state.floats){
    const a = clamp(f.life / f.max, 0, 1);
    ctx.globalAlpha = a * 0.5;
    ctx.font = '700 ' + (f.size+1) + 'px ui-monospace,monospace';
    ctx.fillStyle = '#000';
    ctx.fillText(f.text, f.x, f.y + 1);
    ctx.globalAlpha = a;
    ctx.font = '700 ' + f.size + 'px ui-monospace,monospace';
    ctx.fillStyle = f.color;
    ctx.fillText(f.text, f.x, f.y);
  }
  ctx.restore();
}

function drawWaveProgress(){
  if (!state.waveActive || !state.waveTotal) return;
  const total = state.spawnQ.length + state.enemies.length;
  if (total <= 0) return;
  const done = 1 - total / state.waveTotal;
  const w = 220, x = (W - w)/2, y = H - 22;
  ctx.save();
  ctx.fillStyle = 'rgba(6,11,20,.8)';
  if (ctx.roundRect){ ctx.beginPath(); ctx.roundRect(x-8, y-8, w+16, 18, 9); ctx.fill(); }
  ctx.fillStyle = 'rgba(255,255,255,.10)';
  ctx.fillRect(x, y, w, 4);
  ctx.fillStyle = 'rgba(34,211,238,.28)';
  ctx.fillRect(x, y-1.5, w*clamp(done,0,1), 7);
  ctx.fillStyle = '#22d3ee';
  ctx.fillRect(x, y, w*clamp(done,0,1), 4);
  ctx.font = '700 9px ui-monospace,monospace';
  ctx.fillStyle = '#7b8db1'; ctx.textAlign = 'center';
  ctx.fillText(tr('canvas.waveProgress', { wave: state.wave, left: state.spawnQ.length + state.enemies.length }), W/2, y - 6);
  ctx.restore();
}

/* ============================================================================
   13. UI WIRING
   ========================================================================== */
const shopEl = $('shop'), selPanel = $('selPanel'), threatsEl = $('threats'),
      legendEl = $('legend'), tipEl = $('tip'), bannerEl = $('banner'),
      overlayEl = $('overlay');

const ICONS = {
  firewall: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 2.5 20 6v6c0 5-3.4 8.4-8 9.5C7.4 20.4 4 17 4 12V6l8-3.5Z"/><path d="M4 11h16M12 5v14"/></svg>',
  antivirus: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/></svg>',
  ips: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3 21 19H3L12 3Z"/><circle cx="12" cy="14.5" r="2.4"/><path d="M12 6v5"/></svg>',
  ids: '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 2.5 21.5 12 12 21.5 2.5 12 12 2.5Z"/><path d="M12 8 16 12l-4 4-4-4 4-4Z"/></svg>'
};

let shopSig = '';
/**
 * Rebuild the shop cards only when selection or affordability changes;
 * rebuilding every tick would steal focus from keyboard users.
 * @returns {void}
 */
function renderShop(){
  // Only rebuild the DOM when the visual state actually changed — rebuilding on
  // every resource tick would steal focus from a keyboard user mid-interaction.
  const sig = TOWER_ORDER.map(k =>
    k + (state.selectedType === k ? 'S' : '') + (state.money >= TOWER[k].cost ? 'A' : 'P')
  ).join('|');
  if (sig === shopSig) return;
  shopSig = sig;
  shopEl.innerHTML = TOWER_ORDER.map(k => {
    const d = TOWER[k];
    const afford = state.money >= d.cost;
    const sel = state.selectedType === k;
    return '<button class="card' + (sel?' sel':'') + (afford?'':' poor') + '" data-type="' + k + '" style="--c:' + d.color + '">' +
      '<span class="ico" style="color:' + d.color + '">' + ICONS[k] + '</span>' +
      '<span><span class="nm">' + d.name + '</span>' +
      '<span class="ds">' + d.desc + '</span>' +
      '<span class="st">' + d.statLine(d.stats) + '</span></span>' +
      '<span class="cost">' + d.cost + '</span>' +
      '<span class="kb">' + d.key + '</span>' +
    '</button>';
  }).join('');
}

function renderSelected(){
  const t = state.selected;
  const keepFocus = document.activeElement && document.activeElement.id === 'btnUp';
  if (!t){
    selPanel.innerHTML = '<div class="empty">' + tr('sel.emptyHtml') + '</div>';
    return;
  }
  const def = TOWER[t.type];
  const up = upgradeCost(t);
  const maxed = t.level >= MAX_LEVEL;
  const rows = [];

  rows.push([tr('panel.type'), def.short]);
  rows.push([tr('panel.level'), t.level + ' / ' + MAX_LEVEL]);
  if (t.type !== 'ids'){
    rows.push([tr('panel.effRange'), t.effRange.toFixed(0) + (t.buffRange>0 ? ' <em class="up">(+' + Math.round(t.buffRange*100) + '%)</em>' : '')]);
  } else {
    rows.push([tr('panel.sensorAura'), statOf(t,'range').toFixed(0)]);
  }
  if (t.type === 'firewall' || t.type === 'ips'){
    rows.push([tr('panel.dmgShot'), statOf(t,'damage').toFixed(0)]);
    rows.push([tr('panel.fireRate'), t.effRate.toFixed(2) + '/s' + (t.buffRate>0 ? ' <em class="up">(+' + Math.round(t.buffRate*100) + '%)</em>' : '')]);
    rows.push([tr('panel.dps'), (statOf(t,'damage') * t.effRate).toFixed(0)]);
    if (t.type === 'ips') rows.push([tr('panel.armour'), '<em class="up">' + tr('panel.ignored') + '</em>']);
  }
  if (t.type === 'antivirus'){
    rows.push([tr('panel.scanDps'), t.effDps.toFixed(0) + (t.buffRate>0 ? ' <em class="up">(+' + Math.round(t.buffRate*100) + '%)</em>' : '')]);
    rows.push([tr('panel.exposure'), tr('panel.exposureHint')]);
  }
  if (t.type === 'ids'){
    rows.push([tr('panel.rangeBoost'), '+' + Math.round(statOf(t,'buffRange')*100) + '%']);
    rows.push([tr('panel.rateBoost'), '+' + Math.round(statOf(t,'buffRate')*100) + '%']);
    const linked = state.towers.filter(o => o !== t && o.type !== 'ids' && o.buffRange > 0 &&
      Math.hypot(o.x-t.x,o.y-t.y) <= statOf(t,'range')).length;
    rows.push([tr('panel.linked'), linked]);
  }
  rows.push([tr('panel.kills'), t.kills]);
  rows.push([tr('panel.dealt'), Math.round(t.dealt).toLocaleString()]);
  rows.push([tr('panel.invested'), '◈ ' + totalInvested(t)]);

  selPanel.innerHTML =
    '<div class="tinfo">' +
      '<div class="thead">' +
        '<span class="ico" style="color:' + def.color + '">' + ICONS[t.type] + '</span>' +
        '<span><span class="nm">' + def.name + '</span>' +
        '<span class="lv">NODE ' + t.col + ':' + t.row + '</span>' +
        '<span class="pips">' + Array.from({length:MAX_LEVEL}, (_,i)=>'<i class="'+(i<t.level?'on':'')+'" style="--c:'+def.color+'"></i>').join('') + '</span></span>' +
      '</div>' +
      '<div class="rows">' + rows.map(r => '<div class="r"><span>' + r[0] + '</span><span>' + r[1] + '</span></div>').join('') + '</div>' +
      '<div class="acts">' +
        '<button class="btn primary" id="btnUp"' + (maxed?' disabled':'') + '>' +
          (maxed ? tr('panel.maxLevel') : tr('panel.upgrade', { cost: up })) + '</button>' +
        '<button class="btn danger" id="btnSell">' + tr('panel.sell', { value: sellValue(t) }) + '</button>' +
      '</div>' +
    '</div>';

  const bu = $('btnUp'), bs = $('btnSell');
  if (bu) bu.onclick = () => upgrade(t);
  if (bs) bs.onclick = () => sell(t);
  if (keepFocus && bu && !bu.disabled) bu.focus();
}

function renderThreats(){
  const target = state.wave + 1;
  const shown = state.endless ? target : Math.min(target, TOTAL_WAVES);
  const comp = waveComposition(shown);
  $('wNext').innerHTML = tr('wave.nextHtml', {
    n: shown, total: state.endless ? '∞' : TOTAL_WAVES
  });

  const items = [];
  for (const k of ENEMY_ORDER){
    const c = comp.get(k) || 0;
    if (!c) continue;
    const d = ENEMY[k];
    items.push('<div class="threat"><span class="dot" style="background:' + d.color + '"></span>' +
      '<span class="tn">' + d.name.split(' / ')[0] + '</span>' +
      '<span class="tc">×' + c + '</span>' +
      '<span class="tp">' + d.tag + '</span></div>');
  }
  if (!items.length) items.push('<div class="threat" style="grid-template-columns:1fr"><span class="tn" style="color:#55658a">' + tr('wave.scanning') + '</span></div>');
  threatsEl.innerHTML = items.join('');
}

function renderLegend(){
  legendEl.innerHTML = ENEMY_ORDER.map(k => {
    const d = ENEMY[k];
    return '<div class="leg"><span class="dot" style="background:' + d.color + '"></span>' +
      '<span class="nm"><b>' + d.name.split(' / ')[0] + '</b> — ' + d.desc + '</span>' +
      '<span class="sp">' + tr('legend.speed', { speed: d.speed }) + '</span></div>';
  }).join('');
}

let uiAcc = 0;
/**
 * Refresh HUD readouts and side panels. The countdown path avoids expensive DOM rebuilds.
 * @param {boolean} [countdownOnly] - skip shop/selection/queue rebuilds
 * @returns {void}
 */
function syncUI(countdownOnly){
  $('sMoney').textContent = Math.floor(state.money);
  $('sScore').textContent = state.score.toLocaleString();
  $('sHp').textContent = Math.ceil(state.health);
  $('sWave').textContent = (state.endless ? state.wave : Math.min(state.wave, TOTAL_WAVES)) + '/' + (state.endless ? '∞' : TOTAL_WAVES);
  const p = clamp(state.health/100, 0, 1);
  const fill = $('sHpFill');
  fill.style.width = (p*100) + '%';
  fill.className = p > 0.5 ? '' : p > 0.25 ? 'warn' : 'crit';

  if (!countdownOnly){
    renderShop();
    renderSelected();
    renderThreats();
  }
  const bw = $('btnWave');
  if (state.waveActive){
    bw.textContent = tr('wave.inProgress', { wave: state.wave });
    bw.disabled = true;
  } else if (state.over){
    bw.textContent = tr('wave.ended');
    bw.disabled = true;
  } else {
    bw.textContent = tr('wave.launchBtn', { n: state.endless ? state.wave + 1 : Math.min(state.wave + 1, TOTAL_WAVES) });
    bw.disabled = false;
  }
  const cd = $('wCd');
  if (state.waveActive) cd.innerHTML = tr('wave.active');
  else if (!state.autoWave) cd.innerHTML = tr('wave.manual');
  else cd.innerHTML = tr('wave.autoInHtml', { secs: Math.max(0, Math.ceil(state.countdown)) });
  $('autoTog').className = 'autotog' + (state.autoWave ? ' on' : '');
}

let toastT = null;
function toast(big, warn, sub){
  $('bannerBig').textContent = big;
  $('bannerSub').textContent = sub || '';
  bannerEl.className = 'banner show' + (warn ? ' warn' : '');
  clearTimeout(toastT);
  toastT = setTimeout(() => { bannerEl.className = 'banner' + (warn ? ' warn' : ''); }, 1700);
}

/* Screen-reader narration. A canvas game is otherwise completely opaque to assistive
   tech, so the handful of state changes that actually matter are mirrored into a live
   region. Deliberately not chatty — per-kill announcements would be unusable. */
const srEl = $('srStatus');
let srT = null;
function announce(msg){
  if (!srEl) return;
  clearTimeout(srT);
  srEl.textContent = '';
  srT = setTimeout(() => { srEl.textContent = msg; }, 60);
}

/* Best score persists across sessions where storage is available (file:// origins in
   some browsers deny it — every access is guarded). */
const BEST_KEY = 'network-firewall-best';
function bestScore(){
  try { return Number(localStorage.getItem(BEST_KEY)) || 0; } catch(e){ return 0; }
}
function saveBest(s){
  try {
    if (s > bestScore()){ localStorage.setItem(BEST_KEY, String(s)); return true; }
  } catch(e){}
  return false;
}

/* ============================================================================
   14. END STATES
   ========================================================================== */
function win(){
  state.victory = true;
  state.over = true;
  state.waveActive = false;
  state.spawnQ.length = 0;
  Sfx.win();
  const isBest = saveBest(state.score);
  announce(tr('sr.victory', {
    score: state.score,
    best: isBest ? tr('sr.newBest') : tr('sr.oldBest', { best: bestScore() })
  }));
  showOverlay('win', tr('over.winTitle'), tr('over.winSub'),
    [
      [tr('stat.finalScore'), state.score.toLocaleString() + (isBest ? ' ★' : '')],
      [tr('stat.best'), Math.max(bestScore(), state.score).toLocaleString()],
      [tr('stat.dbIntegrity'), Math.ceil(state.health) + '%']
    ],
    [
      { label:tr('over.btnEndless'), cls:'btn go', fn:() => {
          hideOverlay();
          endOverlayArgs = null;
          state.over = false; state.victory = false; state.endless = true;
          state.countdown = 6; state.waveActive = false;
          syncUI(); toast(tr('toast.endless'), false, tr('toast.endlessSub'));
        }},
      { label:tr('over.btnAgain'), cls:'btn primary', fn:() => reset() }
    ], true);
}
function lose(){
  state.over = true;
  state.victory = false;
  state.waveActive = false;
  state.spawnQ.length = 0;
  Sfx.lose();
  const isBest = saveBest(state.score);
  announce(tr('sr.lose', { wave: state.wave, score: state.score }));
  showOverlay('lose', tr('over.loseTitle'), tr('over.loseSub', { wave: state.wave }),
    [
      [tr('stat.finalScore'), state.score.toLocaleString() + (isBest ? ' ★' : '')],
      [tr('stat.best'), Math.max(bestScore(), state.score).toLocaleString()],
      [tr('stat.wavesCleared'), Math.max(0, state.wave - 1)]
    ],
    [{ label:tr('over.btnReinit'), cls:'btn primary', fn:() => reset() }], true);
}
let endOverlayArgs = null;
/**
 * Show the reusable end/help card. End arguments are cached so closing help restores the result screen.
 * @returns {void}
 */
function showOverlay(kind, title, sub, stats, btns, isEnd){
  if (isEnd) endOverlayArgs = [kind, title, sub, stats, btns, true];
  $('ovCard').className = 'ovcard ' + kind;
  $('ovTag').textContent = tr(kind === 'win' ? 'over.complete' : kind === 'help' ? 'help.title' : 'over.critical');
  $('ovTitle').textContent = title;
  $('ovSub').textContent = sub;
  $('ovGrid').innerHTML = stats.map(s => '<div><span class="k">' + s[0] + '</span><span class="v">' + s[1] + '</span></div>').join('');
  const box = $('ovBtns');
  box.innerHTML = '';
  for (const b of btns){
    const el = document.createElement('button');
    el.className = b.cls; el.textContent = b.label;
    el.onclick = b.fn;
    box.appendChild(el);
  }
  overlayEl.hidden = false;
}
function hideOverlay(){ overlayEl.hidden = true; }
function closeHelp(){
  if (endOverlayArgs) showOverlay.apply(null, endOverlayArgs);
  else hideOverlay();
}

/**
 * Restore the initial state and return to the deployment phase.
 * @returns {void}
 */
function reset(){
  hideOverlay();
  endOverlayArgs = null;
  Object.assign(state, {
    money: 250, health: 100, score: 0,
    wave: 0, waveActive: false, spawnQ: [], spawnT: 0, waveT: 0, waveTotal: 0,
    countdown: 20, towers: [], enemies: [], shots: [], parts: [], floats: [], ripples: [],
    selectedType: null, selected: null, hoverCell: null,
    speed: 1, paused: false, over: false, endless: false, victory: false,
    time: 0, shake: 0, flash: 0, nextId: 1, started: false
  });
  setSpeed(1);
  recalcBuffs();
  syncUI();
  toast(tr('toast.systemReady'), false, tr('toast.readySub'));
}

/* ============================================================================
   14b. START SCREEN
   ========================================================================== */
const startEl = $('startScreen');
/**
 * Dismiss the start screen and begin the simulation.
 * @returns {void}
 */
function launch(){
  if (startEl.hidden) return;
  startEl.hidden = true;
  Sfx.init(); Sfx.resume();
  setSpeed(1);
  Sfx.wave();
  toast(tr('toast.systemReady'), false, tr('toast.readySub'));
  announce(tr('sr.launch'));
}
$('startBtn').onclick = launch;

/* ============================================================================
   15. INPUT
   ========================================================================== */
function canvasPos(ev){
  const r = canvas.getBoundingClientRect();
  return {
    x: (ev.clientX - r.left) * (W / r.width),
    y: (ev.clientY - r.top)  * (H / r.height)
  };
}
function setSpeed(s){
  state.speed = s;
  state.paused = (s === 0);
  for (const b of document.querySelectorAll('#speeds button'))
    b.classList.toggle('on', Number(b.dataset.sp) === s);
}

function hoverTip(px, py){
  let tip = null;
  const col = Math.floor(px/CELL), row = Math.floor(py/CELL);
  const t = towerAt(col, row);
  if (t){
    const def = TOWER[t.type];
    const extra = t.type === 'ids'
      ? '<div class="row"><span>' + tr('tip.sensorAura') + '</span><span>' + statOf(t,'range').toFixed(0) + '</span></div>' +
        '<div class="row"><span>' + tr('tip.buffs') + '</span><span>' + tr('tip.buffValue', { rng: Math.round(statOf(t,'buffRange')*100), rate: Math.round(statOf(t,'buffRate')*100) }) + '</span></div>'
      : '<div class="row"><span>' + tr('tip.range') + '</span><span>' + t.effRange.toFixed(0) + '</span></div>' +
        '<div class="row"><span>' + tr('tip.dps') + '</span><span>' +
          (t.type === 'antivirus' ? t.effDps.toFixed(0) : (statOf(t,'damage')*t.effRate).toFixed(0)) + '</span></div>';
    tip = '<b style="color:' + def.color + '">' + def.name + ' · LV' + t.level + '</b>' +
      extra +
      '<div class="row"><span>' + tr('tip.kills') + '</span><span>' + t.kills + '</span></div>' +
      '<div class="row"><span>' + tr('tip.hint') + '</span><span>' + tr('tip.clickManage') + '</span></div>';
  } else {
    let best = null, bd = 26;
    for (const e of state.enemies){
      const d = Math.hypot(e.x - px, e.y - py);
      if (d < bd){ bd = d; best = e; }
    }
    if (best){
      const d = ENEMY[best.type];
      tip = '<b style="color:' + d.color + '">' + d.name + (best.boss ? ' · CORE' : '') + '</b>' +
        '<div class="row"><span>' + tr('tip.integrity') + '</span><span>' + Math.ceil(best.hp) + ' / ' + Math.ceil(best.maxHp) + '</span></div>' +
        (best.maxShield > 0 ? '<div class="row"><span>' + tr('tip.shield') + '</span><span>' + Math.ceil(best.shield) + '</span></div>' : '') +
        '<div class="row"><span>' + tr('tip.armour') + '</span><span>' + best.armor + '</span></div>' +
        '<div class="row"><span>' + tr('tip.speed') + '</span><span>' + best.baseSpeed.toFixed(0) + '</span></div>' +
        (best.exposure > 0.1 ? '<div class="row"><span>' + tr('tip.exposed') + '</span><span>+' + Math.round(best.exposure*13) + '% dmg</span></div>' : '') +
        '<div class="row"><span>' + tr('tip.leak') + '</span><span>-' + best.leak + ' HP</span></div>';
    }
  }
  return tip;
}

// Pointer Events cover mouse, touch and pen with one code path. On touch there is
// no hover phase, so a tap acts directly (build or select) — the usual mobile
// tower-defense interaction.
canvas.addEventListener('pointermove', ev => {
  if (ev.pointerType === 'touch') return;
  const p = canvasPos(ev);
  state.hoverCell = { col: Math.floor(p.x/CELL), row: Math.floor(p.y/CELL) };
  const tip = hoverTip(p.x, p.y);
  if (tip){
    tipEl.innerHTML = tip;
    tipEl.hidden = false;
    const br = board.getBoundingClientRect();
    tipEl.style.left = (ev.clientX - br.left) + 'px';
    tipEl.style.top  = (ev.clientY - br.top) + 'px';
  } else tipEl.hidden = true;
});

canvas.addEventListener('pointerleave', () => { state.hoverCell = null; tipEl.hidden = true; });

canvas.addEventListener('pointerdown', ev => {
  Sfx.init(); Sfx.resume();
  if (ev.pointerType !== 'mouse') ev.preventDefault();   // suppress synthetic mouse + zoom
  if (state.over) return;

  const p = canvasPos(ev);
  const col = Math.floor(p.x/CELL), row = Math.floor(p.y/CELL);
  if (col < 0 || row < 0 || col >= COLS || row >= ROWS) return;

  // right-click / secondary = cancel the current selection
  if (ev.button === 2){ state.selectedType = null; state.selected = null; syncUI(); return; }

  const existing = towerAt(col, row);
  if (state.selectedType && !existing){
    build(state.selectedType, col, row);
    return;
  }
  if (existing){
    state.selected = (state.selected === existing) ? null : existing;
    state.selectedType = null;
    syncUI();
    return;
  }
  state.selected = null; syncUI();
});
canvas.addEventListener('contextmenu', e => e.preventDefault());

shopEl.addEventListener('click', ev => {
  const card = ev.target.closest('.card');
  if (!card) return;
  const k = card.dataset.type;
  state.selectedType = (state.selectedType === k) ? null : k;
  state.selected = null;
  Sfx.init(); Sfx.resume();
  Sfx.click();
  syncUI();
});

$('btnWave').onclick = () => { Sfx.init(); Sfx.resume(); startWave(); };
$('autoTog').onclick = () => { state.autoWave = !state.autoWave; if (state.autoWave && !state.waveActive) state.countdown = Math.max(state.countdown, 5); syncUI(); };
$('btnRestart').onclick = () => reset();
$('btnSound').onclick = () => { const m = Sfx.toggle(); $('btnSound').textContent = m ? '♪̸' : '♪'; $('btnSound').style.opacity = m ? '.45' : '1'; };
$('btnHelp').onclick = () => showOverlay('help', tr('help.title'), tr('help.sub'),
  [[tr('help.step1Key'), tr('help.step1')],
   [tr('help.step2Key'), tr('help.step2')],
   [tr('help.step3Key'), tr('help.step3')]],
  [{ label:tr('help.gotIt'), cls:'btn primary', fn: () => closeHelp() }]);
$('speeds').addEventListener('click', ev => {
  const b = ev.target.closest('button');
  if (!b) return;
  Sfx.init(); Sfx.resume();
  setSpeed(Number(b.dataset.sp));
});

document.addEventListener('keydown', ev => {
  if (ev.target.tagName === 'INPUT') return;
  const k = ev.key;
  // The start screen holds the simulation; any key press launches it.
  if (!startEl.hidden){
    if (k === 'Enter' || k === ' ') { ev.preventDefault(); launch(); }
    return;
  }
  if (k >= '1' && k <= '4'){
    const t = TOWER_ORDER[Number(k)-1];
    state.selectedType = (state.selectedType === t) ? null : t;
    state.selected = null; Sfx.init(); syncUI();
  }
  else if (k === 'Escape'){ state.selectedType = null; state.selected = null; syncUI(); }
  else if (k === ' '){
    ev.preventDefault();
    if (!state.over && !state.waveActive) startWave();
    else setSpeed(state.speed === 0 ? 1 : 0);
  }
  else if (k === 'u' || k === 'U'){ if (state.selected) upgrade(state.selected); }
  else if (k === 's' || k === 'S'){ if (state.selected) sell(state.selected); }
  else if (k === '+' || k === '=') setSpeed(Math.min(3, state.speed + 1));
  else if (k === '-') setSpeed(Math.max(0, state.speed - 1));
});

window.addEventListener('resize', layout);
if (window.ResizeObserver) new ResizeObserver(layout).observe(stage);

// Coming back to a hidden tab to find the database already breached is the worst
// possible surprise — freeze the simulation instead and let the player resume.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && !state.over && state.speed > 0) setSpeed(0);
});

/* ============================================================================
   16. BOOT
   ========================================================================== */
renderLegend();
layout();
recalcBuffs();
syncUI();
setSpeed(0);                        // hold the simulation until the player presses LAUNCH
requestAnimationFrame(frame);

// expose for automated testing
window.__NF = {
  state, TOWER, ENEMY, build, upgrade, sell, startWave, reset, spawnEnemy,
  Path, W, H, CELL, COLS, ROWS, statOf, recalcBuffs, applyDamage, upgradeCost, sellValue,
  Sfx, TOWER_ORDER, ENEMY_ORDER, MAX_LEVEL, TOTAL_WAVES, buildWave,
  sim: (dt) => step(dt),
  towerAt, canBuild
};


/* ============================================================================
   17. SHARED PAGE CHROME — language selector, share, contact dialog
   ========================================================================== */
const langSelect = document.getElementById('langSelect');
if (langSelect) {
  const langBtn = langSelect.querySelector('.lang-btn');
  const langMenu = langSelect.querySelector('.lang-menu');
  const langItems = [...langMenu.querySelectorAll('li')];
  const langFull = langBtn.querySelector('.lang-full');
  const langCode = langBtn.querySelector('.lang-code');
  const curFile = location.pathname.split('/').pop() || 'index.html';
  /** Mark the option matching this page and sync the button labels. */
  const markLang = () => {
    langItems.forEach(li => {
      const on = li.dataset.value === curFile;
      li.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) { langFull.textContent = li.dataset.full; langCode.textContent = li.dataset.code; }
    });
  };
  const closeLang = () => { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); };
  markLang();
  langBtn.addEventListener('click', e => {
    e.stopPropagation();
    const open = langMenu.hidden;
    langMenu.hidden = !open;
    langBtn.setAttribute('aria-expanded', String(open));
  });
  langItems.forEach(li => li.addEventListener('click', () => { location.href = li.dataset.value; }));
  document.addEventListener('click', e => { if (!langSelect.contains(e.target)) closeLang(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLang(); });
}

/** Share the page with the native share sheet, or copy the URL as a fallback. */
async function sharePage() {
  try {
    if (navigator.share) await navigator.share({ title: document.title, url: location.href });
    else await navigator.clipboard.writeText(location.href);
  } catch (e) { /* user cancelled or clipboard blocked — nothing to do */ }
}
const shareBtn = document.getElementById('shareBtn');
if (shareBtn) shareBtn.addEventListener('click', sharePage);
document.querySelectorAll('[data-foot-share]').forEach(b => b.addEventListener('click', sharePage));

const contactSheet = document.getElementById('contactSheet');
const contactForm = document.getElementById('contactForm');
const contactStatus = document.getElementById('contactStatus');
const cfSend = document.getElementById('cfSend');

/** Hide the contact sheet. */
function closeContact() { if (contactSheet) contactSheet.hidden = true; }
document.querySelectorAll('[data-contact-open]').forEach(btn => btn.addEventListener('click', () => {
  if (!contactSheet) return;
  contactStatus.hidden = true;
  contactStatus.textContent = '';
  contactStatus.className = 'cStatus';
  contactSheet.hidden = false;
  const name = document.getElementById('cfName');
  if (name) name.focus();
}));
document.querySelectorAll('[data-close-contact]').forEach(el => el.addEventListener('click', closeContact));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact();
});

/**
 * Validate the contact form and POST it to the shared contact endpoint.
 * The endpoint only accepts requests from the published GitHub Pages origin,
 * so a failed submit during a localhost preview is expected.
 */
if (contactForm) contactForm.addEventListener('submit', async ev => {
  ev.preventDefault();
  if (cfSend.disabled) return;
  const status = (msg, ok) => {
    contactStatus.hidden = false;
    contactStatus.textContent = msg;
    contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
  };
  const name = document.getElementById('cfName').value.trim();
  const email = document.getElementById('cfEmail').value.trim();
  const message = document.getElementById('cfMessage').value.trim();
  if (!name) { status(tr('contact.errName'), false); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(tr('contact.errEmail'), false); return; }
  if (message.length < 10) { status(tr('contact.errMessage'), false); return; }
  cfSend.disabled = true;
  const sendLabel = cfSend.querySelector('span');
  const oldLabel = sendLabel ? sendLabel.textContent : '';
  if (sendLabel) sendLabel.textContent = tr('contact.sending');
  try {
    const body = new URLSearchParams({
      name, email, message,
      website: contactForm.querySelector('[name="website"]').value || ''
    });
    const res = await fetch('https://jctansg.alwaysdata.net/contact/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      contactForm.reset();
      status(tr('contact.success'), true);
      setTimeout(closeContact, 2200);
    } else {
      status(tr('contact.error'), false);
    }
  } catch (e) {
    status(tr('contact.error'), false);
  } finally {
    cfSend.disabled = false;
    if (sendLabel) sendLabel.textContent = oldLabel;
  }
});
