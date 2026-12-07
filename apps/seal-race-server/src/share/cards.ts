/**
 * Share cards: the 1200x630 PNG a shared Seal Race link shows on X, Telegram, Discord and the rest.
 *
 *   race card  after a race: the seal in the racer's outfit on the track's card art, place "of N", track, time,
 *              PERSONAL BEST / best combo, the Kaspa line (Race on Kaspa only) and the donation line
 *   fit card   from the Shop: the seal in the player's owned outfit, the items, the donation line, a call to action
 *
 * Same method as Kasseal's link previews: SVG drawn by resvg (WebAssembly, no native
 * code), the game's own face (Nunito, OFL, `assets/og`), nothing ever fetched from another host. The seal and its
 * items are 2-D layers exported from the game's models with the game's own attach code (apps/seal-race cardart.html), all from one
 * camera, so they stack. Every figure comes from the server's own records (share/store.ts), never from a client.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

export const OG_WIDTH = 1200;
export const OG_HEIGHT = 630;

/** Where the fonts and art live: SEAL_RACE_OG_DIR, else beside the bundle (`/app/og`), else the source tree. */
function ogDir(): string {
  const env = (process.env.SEAL_RACE_OG_DIR ?? '').trim();
  const dirs = [env, fileURLToPath(new URL('./og/', import.meta.url)), fileURLToPath(new URL('../../assets/og/', import.meta.url))].filter(Boolean);
  for (const d of dirs) if (existsSync(`${d.replace(/\/?$/, '/')}Nunito-Black.ttf`)) return d.replace(/\/?$/, '/');
  throw new Error('share cards: no og asset folder (set SEAL_RACE_OG_DIR)');
}

function wasmBytes(dir: string): Uint8Array {
  try {
    return readFileSync(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));
  } catch {
    return readFileSync(`${dir}resvg.wasm`); // the bundle: build-server.mjs copies it here
  }
}

interface Art {
  fonts: Uint8Array[];
  /** data: URLs by name (`seal/seal-teal`, `seal/item-crown`, `items/crown`, `track-ice-canyon`, ...), loaded on first use. */
  img(name: string): string | null;
}

let ready: Promise<Art> | undefined;

/** Load the renderer and the fonts once, on the first card. */
function renderer(): Promise<Art> {
  ready ??= (async () => {
    const dir = ogDir();
    await initWasm(wasmBytes(dir));
    const fonts = ['Nunito-Bold.ttf', 'Nunito-ExtraBold.ttf', 'Nunito-Black.ttf'].map((f) => new Uint8Array(readFileSync(dir + f)));
    const cache = new Map<string, string | null>();
    const img = (name: string): string | null => {
      if (!/^[a-z0-9/_-]+$/.test(name)) return null;
      let v = cache.get(name);
      if (v !== undefined) return v;
      v = null;
      for (const [ext, mime] of [['png', 'image/png'], ['jpg', 'image/jpeg']] as const) {
        const p = `${dir}${name}.${ext}`;
        if (existsSync(p)) { v = `data:${mime};base64,${readFileSync(p).toString('base64')}`; break; }
      }
      cache.set(name, v);
      return v;
    };
    return { fonts, img };
  })();
  return ready;
}

/** A card's SVG as a PNG. */
export async function renderPng(svg: (art: Art['img']) => string): Promise<Buffer> {
  const art = await renderer();
  const r = new Resvg(svg(art.img), {
    fitTo: { mode: 'width', value: OG_WIDTH },
    font: { fontBuffers: art.fonts, loadSystemFonts: false, defaultFontFamily: 'Nunito' },
  });
  const png = r.render().asPng();
  r.free();
  return Buffer.from(png);
}

// ------------------------------------------------------------------ text

/** Text for SVG and HTML: controls dropped, the five special characters escaped. */
export function esc(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** At most `max` characters (whole code points), an ellipsis when cut; format and control characters dropped. */
export function clip(s: string, max: number): string {
  const cps = [...s.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim()];
  return cps.length <= max ? cps.join('') : `${cps.slice(0, max - 1).join('').trimEnd()}…`;
}

/** A size so that `text` fits `width` px (Nunito Black averages about 0.6 em a character). */
export function fitSize(text: string, width: number, max: number, min: number, em = 0.6): number {
  const n = Math.max(1, [...text].length);
  return Math.round(Math.max(min, Math.min(max, width / (n * em))));
}

/** 1:21.40 (the results screen's format). */
export function fmtTime(ms: number): string {
  const t = ms / 1000;
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
}

export function ordinalSuffix(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return 'th';
  return ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
}

/** 250 / 0.5 / 12.25 / 1,250: KAS from sompi, at most two decimals. */
export function kasText(sompi: bigint): string {
  const kas = Number(sompi) / 1e8;
  return kas.toLocaleString('en-US', { maximumFractionDigits: kas > 0 && kas < 0.01 ? 4 : 2 });
}

/** Miner fees: three significant digits under 1 KAS (0.17, 0.00712). */
export function feeText(sompi: bigint): string {
  const kas = Number(sompi) / 1e8;
  if (kas >= 1) return kas.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return kas.toLocaleString('en-US', { maximumSignificantDigits: 2, maximumFractionDigits: 8 });
}

// ------------------------------------------------------------------ the seal

/** What the seal wears on a card (loadout values; 'none' or absent = nothing). */
export interface Outfit {
  bodyColor: string;
  head?: string;
  neck?: string;
  face?: string;
  body?: string;
}

const LAYER_FILES = new Set(['beanie', 'crown', 'fedora', 'scarf', 'kaspa-chain', 'glasses', 'goggles', 'goggles-up', 'jacket']);
const worn = (v: string | undefined): string | null => (v && v !== 'none' ? v : null);

/**
 * The item layers to stack, back to front (body, neck, face, head), with the goggles rule of the game's Shop stage
 * (render/seal/cosmetics.ts wornValue): pushed up on the forehead unless a hat is worn, then over the eyes.
 */
export function layersOf(o: Outfit): string[] {
  const head = worn(o.head);
  let face = worn(o.face);
  let top = head;
  if (face === 'goggles' && !head) { top = 'goggles-up'; face = null; }
  return [worn(o.body), worn(o.neck), face, top].filter((x): x is string => x !== null && LAYER_FILES.has(x));
}

/** The seal (skin base + item layers) at x, y, size px; a lit pod under it. */
function sealSvg(img: Art['img'], o: Outfit, x: number, y: number, size: number): string {
  const base = img(`seal/seal-${o.bodyColor}`) ?? img('seal/seal-teal');
  // the pod: the lobby's glowing disc with its gold and teal rings (ShopPreview Pod), flattened
  const cx = x + size * 0.5;
  const cy = y + size * 0.86;
  const rx = size * 0.36;
  let s = `<ellipse cx="${cx}" cy="${cy + 6}" rx="${rx * 1.35}" ry="${rx * 0.34}" fill="url(#podGlow)"/>`
    + `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${rx * 0.22}" fill="#0c2333" fill-opacity="0.85" stroke="#ffc56b" stroke-width="3"/>`
    + `<ellipse cx="${cx}" cy="${cy}" rx="${rx * 0.72}" ry="${rx * 0.155}" fill="none" stroke="#7ff0e0" stroke-width="2.5"/>`;
  if (base) s += `<image href="${base}" x="${x}" y="${y}" width="${size}" height="${size}"/>`;
  for (const l of layersOf(o)) {
    const it = img(`seal/item-${l}`);
    if (it) s += `<image href="${it}" x="${x}" y="${y}" width="${size}" height="${size}"/>`;
  }
  return s;
}

const DEFS_COMMON = '<radialGradient id="podGlow"><stop offset="0" stop-color="#7ff0e0" stop-opacity="0.55"/><stop offset="1" stop-color="#7ff0e0" stop-opacity="0"/></radialGradient>'
  + '<filter id="soft" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#000814" flood-opacity="0.55"/></filter>';

/** "KASSEAL × SEAL RACE" with the Kasseal seal, top left. */
function brandSvg(img: Art['img'], x: number, y: number): string {
  const seal = img('kasseal-seal');
  return (seal ? `<image href="${seal}" x="${x}" y="${y - 34}" width="46" height="46"/>` : '')
    + `<text x="${x + 58}" y="${y}" font-size="23" font-weight="900" letter-spacing="3.2" fill="#ffffff">KASSEAL <tspan fill="#ffc56b">×</tspan> SEAL RACE</text>`;
}

/** A pill tag; returns its svg and width. */
function pill(text: string, x: number, y: number, kind: 'gold' | 'teal'): { svg: string; w: number } {
  const w = Math.round(36 + [...text].length * 15.2);
  const svg = kind === 'gold'
    ? `<rect x="${x}" y="${y}" width="${w}" height="44" rx="22" fill="#ffc56b"/><text x="${x + w / 2}" y="${y + 30}" text-anchor="middle" font-size="22" font-weight="900" letter-spacing="1.6" fill="#3a2400">${esc(text)}</text>`
    : `<rect x="${x}" y="${y}" width="${w}" height="44" rx="22" fill="#0b2a36" fill-opacity="0.85" stroke="#7ff0e0" stroke-width="2.5"/><text x="${x + w / 2}" y="${y + 30}" text-anchor="middle" font-size="22" font-weight="900" letter-spacing="1.6" fill="#7ff0e0">${esc(text)}</text>`;
  return { svg, w };
}

/** The donation line: a heart and the text. */
function donationSvg(text: string, x: number, y: number, size = 25): string {
  // a small heart (two arcs and a point), gold
  const h = `<path transform="translate(${x} ${y - 22}) scale(1.15)" d="M12 21s-7.5-4.6-9.6-9.1C.9 8.7 2.7 5 6.3 5c2.1 0 3.6 1.2 4.4 2.6h2.6C14.1 6.2 15.6 5 17.7 5c3.6 0 5.4 3.7 3.9 6.9C19.5 16.4 12 21 12 21z" fill="#ffc56b"/>`;
  return h + `<text x="${x + 40}" y="${y}" font-size="${size}" font-weight="800" fill="#ffe2a8" filter="url(#soft)">${esc(text)}</text>`;
}

// ------------------------------------------------------------------ race card

export interface RaceCardInput {
  /** Display name (already public on the results and the leaderboard); null = none shown. */
  name: string | null;
  track: string;
  trackName: string;
  place: number;
  field: number;
  /** Race time from GO, ms; null = did not finish. */
  timeMs: number | null;
  pb: boolean;
  /** Most tricks landed in one jump (shown from 2). */
  combo: number;
  outfit: Outfit;
  /** Race on Kaspa: this racer's records (null when the race was not on chain). */
  chain: { moves: number; tx: number; feeSompi: bigint } | null;
  /** All-time shop total, sompi (0 = no line). */
  donatedSompi: bigint;
  host: string;
}

export function kaspaLine(c: NonNullable<RaceCardInput['chain']>): string {
  const n = (x: number) => x.toLocaleString('en-US');
  return `${n(c.moves)} ${c.moves === 1 ? 'move' : 'moves'} · ${n(c.tx)} Kaspa ${c.tx === 1 ? 'transaction' : 'transactions'} · ${feeText(c.feeSompi)} KAS paid to miners`;
}

export const donationLine = (sompi: bigint): string => `Donated ${kasText(sompi)} KAS to the Kaspa dollar`;

export function raceCardSvg(c: RaceCardInput): (img: Art['img']) => string {
  return (img) => {
    const px = 64;
    const track = img(`track-${c.track}`);
    const gold = c.place === 1 && c.timeMs !== null;
    const suffix = ordinalSuffix(c.place);
    let y = 108;
    let body = brandSvg(img, px, y);
    if (c.name) {
      const name = clip(c.name, 22);
      body += `<text x="${px}" y="${y + 56}" font-size="${fitSize(name, 560, 40, 28)}" font-weight="800" fill="#cfefff">${esc(name)}</text>`;
    }
    // "2nd of 10": one text run (resvg lays the pieces out, so no widths are guessed)
    y = 338;
    body += `<text x="${px - 8}" y="${y}" font-size="200" font-weight="900" letter-spacing="-6" fill="${gold ? 'url(#goldInk)' : '#ffffff'}" filter="url(#soft)">${c.place}`
      + `<tspan font-size="74" dx="10" dy="-104" letter-spacing="0" fill="${gold ? '#ffd77e' : '#ffffff'}">${suffix}</tspan>`
      + `<tspan font-size="54" font-weight="800" dx="22" dy="96" letter-spacing="0" fill="#9fc3d6">of ${c.field}</tspan></text>`;
    // track · time
    y = 404;
    body += `<text x="${px}" y="${y}" font-size="28" font-weight="900" letter-spacing="3.5" fill="#7ff0e0">${esc(c.trackName.toUpperCase())}`
      + `<tspan dx="14" letter-spacing="0" fill="#5b7f92">·</tspan>`
      + `<tspan dx="14" font-size="${c.timeMs === null ? 34 : 48}" letter-spacing="0" fill="#ffffff">${c.timeMs === null ? 'Did not finish' : fmtTime(c.timeMs)}</tspan></text>`;
    let tagX = px;
    const tags: string[] = [];
    if (c.pb && c.timeMs !== null) { const p = pill('PERSONAL BEST', tagX, 432, 'gold'); tags.push(p.svg); tagX += p.w + 14; }
    if (c.combo >= 2) { const p = pill(`BEST COMBO ×${c.combo}`, tagX, 432, 'teal'); tags.push(p.svg); }
    body += tags.join('');
    // the footer lines, bottom up
    let fy = OG_HEIGHT - 50;
    if (c.donatedSompi > 0n) { const d = donationLine(c.donatedSompi); body += donationSvg(d, px, fy, fitSize(d, 740, 25, 16, 0.53)); fy -= 46; }
    if (c.chain && (c.chain.moves > 0 || c.chain.tx > 0)) {
      const k = img('kaspa-logo');
      const line = kaspaLine(c.chain);
      body += (k ? `<image href="${k}" x="${px}" y="${fy - 27}" width="32" height="32"/>` : '')
        + `<text x="${px + 42}" y="${fy}" font-size="${fitSize(line, 740, 23, 15, 0.53)}" font-weight="800" fill="#d7f6ff" filter="url(#soft)">${esc(line)}</text>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}" font-family="Nunito">`
      + '<defs>' + DEFS_COMMON
      + '<linearGradient id="shade" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#05121c" stop-opacity="0.95"/><stop offset="0.42" stop-color="#05121c" stop-opacity="0.82"/><stop offset="0.7" stop-color="#05121c" stop-opacity="0.2"/><stop offset="1" stop-color="#05121c" stop-opacity="0.35"/></linearGradient>'
      + '<linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0.55" stop-color="#05121c" stop-opacity="0"/><stop offset="1" stop-color="#05121c" stop-opacity="0.75"/></linearGradient>'
      + '<linearGradient id="goldInk" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff1c2"/><stop offset="0.55" stop-color="#ffc56b"/><stop offset="1" stop-color="#e6962e"/></linearGradient>'
      + '</defs>'
      + `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="#0b1f2e"/>`
      + (track ? `<image href="${track}" x="-30" y="0" width="1260" height="630" preserveAspectRatio="xMidYMid slice"/>` : '')
      + `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#shade)"/>`
      + `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#floor)"/>`
      + sealSvg(img, c.outfit, 660, 40, 540)
      + body
      + `<text x="${OG_WIDTH - 48}" y="${OG_HEIGHT - 34}" text-anchor="end" font-size="30" font-weight="900" fill="#ffffff" filter="url(#soft)">${esc(c.host)}</text>`
      + `<rect x="0" y="0" width="${OG_WIDTH}" height="8" fill="${gold ? '#ffc56b' : '#7ff0e0'}"/>`
      + '</svg>';
  };
}

// ------------------------------------------------------------------ fit card

export interface FitItemLine {
  /** Item name ('Ice Crown', 'Galaxy'). */
  name: string;
  /** 'Head', 'Neck', 'Face', 'Body', 'Skin'. */
  slot: string;
  /** Picture: an item icon (`items/<icon>`), or a skin swatch colour. */
  icon?: string;
  hex?: string;
}

export interface FitCardInput {
  name: string | null;
  outfit: Outfit;
  lines: FitItemLine[];
  /** Shop items the player owns (bundles count their items). */
  ownedCount: number;
  donatedSompi: bigint;
  host: string;
}

/** "Donated 250 KAS to the Kaspa dollar · 3 items", "3 items in the Locker", or '' (nothing owned, nothing given). */
export function fitCountLine(c: Pick<FitCardInput, 'ownedCount' | 'donatedSompi'>): string {
  const items = `${c.ownedCount} ${c.ownedCount === 1 ? 'item' : 'items'}`;
  if (c.donatedSompi > 0n) return `${donationLine(c.donatedSompi)} · ${items}`;
  return c.ownedCount > 0 ? `${items} in the Locker` : '';
}

/** Stars for the fit card's sky: fixed positions (the same on every card). */
const STARS: [number, number, number][] = [[612, 66, 1.6], [1120, 58, 2.2], [980, 140, 1.3], [700, 150, 1.1], [1164, 250, 1.4], [540, 40, 1.2], [86, 70, 1.5], [180, 150, 1.1], [40, 300, 1.3], [430, 110, 1.8], [330, 60, 1.2], [880, 40, 1.4], [1060, 330, 1.1], [610, 590, 1.2]];

export function fitCardSvg(c: FitCardInput): (img: Art['img']) => string {
  return (img) => {
    const rx = 556;
    let y = 96;
    let body = brandSvg(img, rx, y);
    y += 70;
    const title = c.name ? `${clip(c.name, 20)}'s fit` : 'My fit';
    body += `<text x="${rx}" y="${y}" font-size="${fitSize(title, 560, 62, 38, 0.58)}" font-weight="900" fill="#ffffff" filter="url(#soft)">${esc(title)}</text>`;
    y += 28;
    const shown = c.lines.slice(0, 5);
    const rowH = shown.length > 4 ? 62 : 70;
    for (const l of shown) {
      const tile = rowH - 10;
      body += `<rect x="${rx}" y="${y}" width="${tile}" height="${tile}" rx="14" fill="#ffffff" fill-opacity="0.08" stroke="#9eeee2" stroke-opacity="0.35" stroke-width="1.5"/>`;
      const icon = l.icon ? img(`items/${l.icon}`) : null;
      if (icon) body += `<image href="${icon}" x="${rx + 3}" y="${y + 3}" width="${tile - 6}" height="${tile - 6}"/>`;
      else if (l.hex) body += `<circle cx="${rx + tile / 2}" cy="${y + tile / 2}" r="${tile * 0.3}" fill="${l.hex === '#1b0f4a' ? 'url(#galaxy)' : esc(l.hex)}" stroke="#ffffff" stroke-opacity="0.6" stroke-width="2"/>`;
      body += `<text x="${rx + tile + 18}" y="${y + tile / 2 - 2}" font-size="28" font-weight="900" fill="#ffffff">${esc(clip(l.name, 26))}</text>`
        + `<text x="${rx + tile + 18}" y="${y + tile / 2 + 24}" font-size="17" font-weight="800" letter-spacing="2" fill="#7ff0e0">${esc(l.slot.toUpperCase())}</text>`;
      y += rowH;
    }
    const fy = OG_HEIGHT - 128;
    const count = fitCountLine(c);
    if (c.donatedSompi > 0n) body += donationSvg(count, rx, fy, fitSize(count, OG_WIDTH - 48 - rx - 40, 25, 17, 0.53));
    else if (count !== '') body += `<text x="${rx}" y="${fy}" font-size="25" font-weight="800" fill="#cfefff">${esc(count)}</text>`;
    // the call to action
    const cta = `Get yours at ${c.host}`;
    const w = Math.round(64 + [...cta].length * 15.6);
    body += `<rect x="${rx}" y="${OG_HEIGHT - 94}" width="${w}" height="58" rx="29" fill="url(#ctaInk)"/>`
      + `<text x="${rx + w / 2}" y="${OG_HEIGHT - 56}" text-anchor="middle" font-size="27" font-weight="900" fill="#05212a">${esc(cta)}</text>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${OG_WIDTH}" height="${OG_HEIGHT}" viewBox="0 0 ${OG_WIDTH} ${OG_HEIGHT}" font-family="Nunito">`
      + '<defs>' + DEFS_COMMON
      + '<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#132b52"/><stop offset="0.6" stop-color="#0b1f2e"/><stop offset="1" stop-color="#071621"/></linearGradient>'
      + '<radialGradient id="spot" cx="270" cy="330" r="380" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#4ff0dc" stop-opacity="0.34"/><stop offset="0.55" stop-color="#3a7bd5" stop-opacity="0.12"/><stop offset="1" stop-color="#3a7bd5" stop-opacity="0"/></radialGradient>'
      + '<radialGradient id="galaxy" cx="0.35" cy="0.35" r="0.8"><stop offset="0" stop-color="#c58cff"/><stop offset="0.5" stop-color="#4b2aa8"/><stop offset="1" stop-color="#1b0f4a"/></radialGradient>'
      + '<linearGradient id="ctaInk" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9ff7ea"/><stop offset="1" stop-color="#41c9b8"/></linearGradient>'
      + '<pattern id="dots" width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="14" cy="14" r="1.1" fill="#9eeee2" fill-opacity="0.13"/></pattern>'
      + '</defs>'
      + `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#sky)"/>`
      + `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#dots)"/>`
      + `<rect width="${OG_WIDTH}" height="${OG_HEIGHT}" fill="url(#spot)"/>`
      + STARS.map(([x, sy, r]) => `<circle cx="${x}" cy="${sy}" r="${r}" fill="#ffffff" fill-opacity="0.8"/>`).join('')
      + sealSvg(img, c.outfit, -10, 30, 560)
      + body
      + `<rect x="0" y="0" width="${OG_WIDTH}" height="8" fill="#7ff0e0"/>`
      + '</svg>';
  };
}

// ------------------------------------------------------------------ cache and budget

/**
 * The server-wide budget for drawing new cards (as Kasseal's og.ts): a card takes about 100-200 ms of the game
 * server's only thread, so at most `perS` new ones a second (burst `burst`). Cached cards are never counted.
 */
export class RenderBudget {
  #tokens: number;
  #at: number;
  readonly #perS: number;
  readonly #burst: number;
  readonly #clock: () => number;
  constructor(perS = 1, burst = 4, clock: () => number = Date.now) {
    this.#perS = perS;
    this.#burst = burst;
    this.#tokens = burst;
    this.#clock = clock;
    this.#at = clock();
  }

  take(): boolean {
    const now = this.#clock();
    this.#tokens = Math.min(this.#burst, this.#tokens + ((now - this.#at) / 1000) * this.#perS);
    this.#at = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}

/** Rendered cards by key, each kept `ttlMs`; bounded by count and by bytes (the oldest goes first). */
export class CardCache {
  readonly #items = new Map<string, { atMs: number; png: Promise<Buffer>; bytes: number }>();
  readonly #clock: () => number;
  readonly #ttlMs: number;
  readonly #maxItems: number;
  readonly #maxBytes: number;
  #bytes = 0;
  constructor(opts: { ttlMs?: number; maxItems?: number; maxBytes?: number; clock?: () => number } = {}) {
    this.#ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.#maxItems = opts.maxItems ?? 150;
    this.#maxBytes = opts.maxBytes ?? 48 * 1024 * 1024;
    this.#clock = opts.clock ?? Date.now;
  }

  get size(): number {
    return this.#items.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** A fresh card for `key`, if kept (serving it draws nothing). */
  peek(key: string): Promise<Buffer> | null {
    const hit = this.#items.get(key);
    if (!hit) return null;
    if (this.#clock() - hit.atMs >= this.#ttlMs) { this.#drop(key); return null; }
    return hit.png;
  }

  /** Keep `png` for `key` (a failed render is not kept). */
  put(key: string, png: Promise<Buffer>): Promise<Buffer> {
    this.#drop(key);
    const e = { atMs: this.#clock(), png, bytes: 0 };
    this.#items.set(key, e);
    png.then((b) => {
      if (this.#items.get(key) !== e) return;
      e.bytes = b.length;
      this.#bytes += b.length;
      this.#trim();
    }, () => { if (this.#items.get(key) === e) this.#items.delete(key); });
    this.#trim();
    return png;
  }

  #drop(key: string): void {
    const e = this.#items.get(key);
    if (!e) return;
    this.#bytes -= e.bytes;
    this.#items.delete(key);
  }

  #trim(): void {
    while (this.#items.size > this.#maxItems || (this.#bytes > this.#maxBytes && this.#items.size > 1)) this.#drop(this.#items.keys().next().value!);
  }
}

// ------------------------------------------------------------------ the bot page

export interface PageMeta {
  title: string;
  description: string;
  /** The card's absolute URL. */
  image: string | null;
  /** The share link's absolute URL. */
  url: string;
  /** Where people go (the game). */
  play: string;
}

/** The page a link preview bot reads: the Open Graph and X card tags, and a link into the game. */
export function pageHtml(m: PageMeta): string {
  const t = esc(m.title);
  const d = esc(m.description);
  const u = esc(m.url);
  const img = m.image === null ? '' : esc(m.image);
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + `<title>${t}</title>`
    + `<meta name="description" content="${d}">`
    + `<link rel="canonical" href="${u}">`
    + '<meta property="og:site_name" content="Seal Race · Kasseal">'
    + '<meta property="og:type" content="website">'
    + `<meta property="og:title" content="${t}">`
    + `<meta property="og:description" content="${d}">`
    + `<meta property="og:url" content="${u}">`
    + (img === '' ? '' : `<meta property="og:image" content="${img}"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="${OG_WIDTH}"><meta property="og:image:height" content="${OG_HEIGHT}"><meta property="og:image:alt" content="${t}">`)
    + `<meta name="twitter:card" content="${img === '' ? 'summary' : 'summary_large_image'}">`
    + `<meta name="twitter:title" content="${t}">`
    + `<meta name="twitter:description" content="${d}">`
    + (img === '' ? '' : `<meta name="twitter:image" content="${img}">`)
    + `</head><body><a href="${esc(m.play)}">${t}</a></body></html>`;
}

/** Link preview bots (the same list as Kasseal's Caddy `@shareBots`). */
export const SHARE_BOTS = /twitterbot|facebookexternalhit|facebookcatalog|meta-externalagent|discordbot|slackbot|slack-imgproxy|telegrambot|whatsapp|linkedinbot|skypeuripreview|redditbot|pinterestbot|embedly|iframely|mastodon|cardyb|bluesky|vkshare/i;
