/**
 * The chat filter (pure, no state): cleans a typed line and decides whether it
 * may be shown. Refuses links, wallet addresses and seed-phrase / private-key
 * look-alikes and slurs; masks swearing (f***). Obfuscations are folded first:
 * leetspeak (5h1t), look-alike letters (Cyrillic, accents), spacing (f u c k,
 * f.u.c.k, fu ck) and repeated letters (fuuuck). Word lists: chatWords.ts.
 */
import { CHAT_MAX } from '@kasseal/seal-race-net';
import type { ChatRefusal } from '@kasseal/seal-race-net';
import { BIP39_WORDS } from './bip39.ts';
import { ALLOW, BLOCK_PHRASES, BLOCK_STEMS, BLOCK_WORDS, MASK_STEMS, MASK_WORDS } from './chatWords.ts';

export type FilterResult =
  | { ok: true; text: string; masked: number }
  | { ok: false; reason: Extract<ChatRefusal, 'empty' | 'too-long' | 'blocked' | 'link' | 'address' | 'seed'> };

/** NFKC, control and invisible characters out, piled-up accents trimmed, one line, single spaces. */
export function cleanChat(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// ------------------------------------------------------------------ folding

const CONFUSABLE: Readonly<Record<string, string>> = {
  'а': 'a', 'е': 'e', 'ё': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ї': 'i', 'ј': 'j', 'ѕ': 's', 'к': 'k',
  'м': 'm', 'н': 'h', 'т': 't', 'в': 'b', 'г': 'r', 'п': 'n', 'ı': 'i', 'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v',
  'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'ł': 'l', 'đ': 'd',
};
const LEET: Readonly<Record<string, string>> = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '@': 'a', '$': 's', '!': 'i', '|': 'i', '€': 'e', '+': 't',
};

/** One character → plain a-z letters ('' for a separator). `alt` reads 1 and | as l instead of i. */
function foldChar(ch: string, alt: boolean): string {
  let c = ch.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
  c = CONFUSABLE[c] ?? c;
  if (alt && (c === '1' || c === '|')) return 'l';
  c = LEET[c] ?? c;
  return /^[a-z]+$/.test(c) ? c : '';
}

/** Letters only, look-alikes folded, no leetspeak (for links). */
function plain(s: string): string {
  let out = '';
  for (const ch of s.toLowerCase()) {
    const c = ch.normalize('NFKD').replace(/\p{M}/gu, '');
    out += CONFUSABLE[c] ?? c;
  }
  return out;
}

// ------------------------------------------------------------------ word matching

/** A word as a pattern that also matches repeated letters: "ass" → a+s{2,}. */
function pat(w: string): string {
  return w.replace(/(.)\1*/g, (m: string, c: string) => (m.length === 1 ? `${c}+` : `${c}{${m.length},}`));
}
const stemRe = (list: readonly string[]) => list.map((w) => new RegExp(pat(w)));
const wordRe = (list: readonly string[]) => list.map((w) => new RegExp(`^(?:${pat(w)})(?:e?s)?$`));
const exactRe = (list: readonly string[]) => list.map((w) => new RegExp(`^(?:${pat(w)})(?:s|es|ing|er|ers|ed|y)?$`));

const BLOCK_STEM_RE = stemRe(BLOCK_STEMS);
const BLOCK_WORD_RE = wordRe(BLOCK_WORDS);
const BLOCK_JOIN_RE = exactRe([...BLOCK_STEMS, ...BLOCK_WORDS]);
const BLOCK_PHRASE_RE = stemRe(BLOCK_PHRASES);
const MASK_STEM_RE = stemRe(MASK_STEMS);
const MASK_WORD_RE = wordRe(MASK_WORDS);
const MASK_JOIN_RE = exactRe([...MASK_STEMS, ...MASK_WORDS]);

/** Harmless words that contain a stem are cut out before the stems are checked. */
function unallow(f: string): string {
  let s = f;
  for (const a of ALLOW) if (s.includes(a)) s = s.split(a).join('-');
  return s;
}

type Hit = 0 | 1 | 2; // none, mask, block

function piecesHit(f: string): Hit {
  if (BLOCK_WORD_RE.some((r) => r.test(f))) return 2;
  const u = unallow(f);
  if (BLOCK_STEM_RE.some((r) => r.test(u))) return 2;
  if (MASK_WORD_RE.some((r) => r.test(f)) || MASK_STEM_RE.some((r) => r.test(u))) return 1;
  return 0;
}

function joinedHit(f: string): Hit {
  if (BLOCK_JOIN_RE.some((r) => r.test(f))) return 2;
  if (MASK_JOIN_RE.some((r) => r.test(f))) return 1;
  return 0;
}

interface Piece { start: number; end: number; f: string; gap: string }

/** Runs of letters (after folding) with their place in the line and the separator before them. */
function piecesOf(chars: readonly string[], alt: boolean): Piece[] {
  const out: Piece[] = [];
  let cur: Piece | null = null;
  let gap = '';
  let pos = 0;
  for (const ch of chars) {
    const f = foldChar(ch, alt);
    if (f) {
      if (!cur) { cur = { start: pos, end: pos, f: '', gap }; out.push(cur); }
      cur.f += f;
      cur.end = pos + 1;
      gap = '';
    } else {
      cur = null;
      gap += ch;
    }
    pos++;
  }
  return out;
}

/** Scan one folding variant: 2 = block, else the pieces to mask. */
function scan(chars: readonly string[], alt: boolean): { block: boolean; mask: Set<number>; pieces: Piece[] } {
  const ps = piecesOf(chars, alt);
  const mask = new Set<number>();
  const all = ps.map((p) => p.f).join('');
  if (BLOCK_PHRASE_RE.some((r) => r.test(unallow(all)))) return { block: true, mask, pieces: ps };
  // 1. each word on its own
  for (let i = 0; i < ps.length; i++) {
    const h = piecesHit(ps[i]!.f);
    if (h === 2) return { block: true, mask, pieces: ps };
    if (h === 1) mask.add(i);
  }
  // 2. spaced-out letters: "f u c k", "f.u.c.k" (3+ single letters, short gaps)
  for (let i = 0; i < ps.length; ) {
    let j = i;
    while (j < ps.length && ps[j]!.f.length === 1 && (j === i || ps[j]!.gap.length <= 2)) j++;
    if (j - i >= 3) {
      const run = ps.slice(i, j).map((p) => p.f).join('');
      // any word inside the run: "lol f u c k" → the run "fuck"
      const h = Math.max(piecesHit(run), joinedHit(run)) as Hit;
      if (h === 2) return { block: true, mask, pieces: ps };
      if (h === 1) for (let k = i; k < j; k++) mask.add(k);
    }
    i = Math.max(j, i + 1);
  }
  // 3. a word split in two or three short parts: "fu ck", "sh it" (the parts must make the whole word)
  for (let i = 0; i < ps.length; i++) {
    for (let n = 2; n <= 3 && i + n <= ps.length; n++) {
      const part = ps.slice(i, i + n);
      if (part.some((p) => p.f.length > 4) || part.slice(1).some((p) => p.gap.length > 2)) continue;
      const h = joinedHit(part.map((p) => p.f).join(''));
      if (h === 2) return { block: true, mask, pieces: ps };
      if (h === 1) for (let k = i; k < i + n; k++) mask.add(k);
    }
  }
  return { block: false, mask, pieces: ps };
}

// ------------------------------------------------------------------ links, addresses, seeds

const TLDS = [
  'com', 'net', 'org', 'io', 'gg', 'xyz', 'app', 'me', 'co', 'tv', 'ly', 'ru', 'cn', 'uk', 'de', 'fr', 'info', 'biz', 'link', 'site',
  'online', 'fun', 'shop', 'store', 'club', 'live', 'pro', 'top', 'vip', 'cc', 'ws', 'ai', 'dev', 'finance', 'money', 'cash', 'exchange',
  'trade', 'market', 'kas', 'crypto', 'eth', 'sol', 'nft', 'games', 'game', 'win', 'bet', 'casino', 'click', 'page', 'art', 'lol', 'wtf',
  'zone', 'space', 'tech', 'cloud', 'sh', 'fm', 'nl', 'ch', 'ca', 'au', 'jp', 'kr', 'br', 'es', 'pl', 'se', 'fi', 'dk', 'eu', 'asia',
  'tk', 'ml', 'ga', 'cf', 'gq', 'su', 'ua', 'kz', 'tr', 'ir', 'pk', 'vn', 'ph', 'sg', 'hk', 'tw', 'mx', 'ar', 'cl', 'za', 'ng', 'ae',
  'gl', 'gs', 'ms', 'st', 'su', 'network', 'social', 'chat', 'gift', 'claim', 'airdrop',
];
const DOMAIN = new RegExp(`(?:^|[^a-z0-9-])[a-z0-9][a-z0-9-]*\\.(?:${TLDS.join('|')})(?![a-z0-9])`);
const SPACED_DOMAIN = /[a-z0-9-]{2,}\s*(?:\.\s+|\s+\.\s*)(?:com|net|org|io|gg|xyz|app)(?![a-z0-9])/;
const OBFUSCATED_DOT = /\s*(?:\(\s*(?:dot|\.)\s*\)|\[\s*(?:dot|\.)\s*\]|\{\s*(?:dot|\.)\s*\}|\s+dot\s+)\s*/g;

export function hasLink(text: string): boolean {
  const t = plain(text);
  if (/[a-z]{2,10}:\/\/|\bwww\s*\.|:\/\//.test(t)) return true;
  if (/\b\d{1,3}(?:\s*\.\s*\d{1,3}){3}\b/.test(t)) return true;
  if (/\b(?:discord|telegram|t)\s*[./]\s*(?:gg|me)\b/.test(t)) return true;
  const d = t.replace(OBFUSCATED_DOT, '.');
  return DOMAIN.test(d) || SPACED_DOMAIN.test(t);
}

export function hasAddress(text: string): boolean {
  const t = text.toLowerCase();
  if (/\bkaspa(?:test|dev|sim)?\s*:\s*[a-z0-9]{10,}/.test(t)) return true;
  if (/\b0x[0-9a-f]{20,}/.test(t)) return true;
  if (/\b(?:bc1|tb1|ltc1|addr1)[a-z0-9]{15,}/.test(t)) return true;
  // any long letters-and-digits run (base58, bech32, hex): no word looks like that
  for (const tok of t.split(/[^a-z0-9]+/)) if (tok.length >= 25 && /[a-z]/.test(tok) && /\d/.test(tok)) return true;
  return false;
}

/** Consecutive BIP-39 words that make a line look like a seed phrase. */
const SEED_RUN = 11;

export function hasSeed(text: string): boolean {
  const t = text.toLowerCase();
  if (/(?:^|[^0-9a-f])[0-9a-f]{64}(?![0-9a-f])/.test(t)) return true;
  if (/\b[xyzkt]prv[a-z0-9]{20,}/.test(t)) return true;
  // a seed phrase: eleven or more BIP-39 words in a row (numbered or not; one typo in a 12-word phrase still counts)
  let run = 0;
  for (const tok of t.split(/[^a-z]+/).filter(Boolean)) {
    if (BIP39_WORDS.has(tok)) {
      if (++run >= SEED_RUN) return true;
    } else run = 0;
  }
  return false;
}

// ------------------------------------------------------------------ the filter

export function filterChat(raw: string): FilterResult {
  const text = cleanChat(raw);
  if (text.length === 0) return { ok: false, reason: 'empty' };
  // the seed warning first: it matters more than the length
  if (hasSeed(text)) return { ok: false, reason: 'seed' };
  const chars = [...text];
  if (chars.length > CHAT_MAX) return { ok: false, reason: 'too-long' };
  if (hasLink(text)) return { ok: false, reason: 'link' };
  if (hasAddress(text)) return { ok: false, reason: 'address' };
  const a = scan(chars, false);
  if (a.block) return { ok: false, reason: 'blocked' };
  const masks: { start: number; end: number }[] = [...a.mask].map((i) => a.pieces[i]!);
  if (/[1|]/.test(text)) {
    const b = scan(chars, true);
    if (b.block) return { ok: false, reason: 'blocked' };
    for (const i of b.mask) masks.push(b.pieces[i]!);
  }
  if (masks.length === 0) return { ok: true, text, masked: 0 };
  // f*** : keep the first letter of each masked word (of a spaced-out run, the run's first letter)
  const out = chars.slice();
  const covered = new Set<number>();
  masks.sort((x, y) => x.start - y.start);
  let runEnd = -Infinity;
  for (const m of masks) {
    for (let k = m.start; k < m.end; k++) {
      const first = k === m.start && m.start > runEnd + 3;
      if (!first) covered.add(k);
    }
    runEnd = Math.max(runEnd, m.end);
  }
  for (const k of covered) if (/\S/.test(out[k]!)) out[k] = '*';
  return { ok: true, text: out.join(''), masked: masks.length };
}
