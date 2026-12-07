/**
 * Display names: sanitising, a basic profanity filter and reserved names.
 * The same function runs in the client (instant feedback) and on the server
 * (the check that counts).
 */

export const NAME_MIN = 3;
export const NAME_MAX = 16;

export type NameReason = 'empty' | 'too-short' | 'too-long' | 'bad-chars' | 'profanity' | 'reserved';

export type NameCheck = { ok: true; name: string } | { ok: false; reason: NameReason };

export const NAME_REASON_TEXT: Readonly<Record<NameReason, string>> = {
  empty: 'Pick a name.',
  'too-short': `Names need at least ${NAME_MIN} characters.`,
  'too-long': `Names can have at most ${NAME_MAX} characters.`,
  'bad-chars': 'Use letters, digits, spaces, _ - or . only.',
  profanity: 'Please pick a friendlier name.',
  reserved: 'That name is reserved.',
};

const ALLOWED = /^[A-Za-z0-9 _.-]+$/;

/** Stems refused anywhere in the name (after folding look-alike characters). */
const STEMS = [
  'fuck', 'fuk', 'fck', 'shit', 'cunt', 'bitch', 'nigger', 'nigga', 'faggot', 'whore', 'slut', 'rapist',
  'retard', 'dildo', 'porn', 'pussy', 'penis', 'vagina', 'wank', 'twat', 'nazi', 'hitler', 'kike',
  'molest', 'jizz', 'bastard', 'asshole', 'motherf', 'cocksuck', 'blowjob', 'handjob', 'kkk',
];
/** Words refused only as a whole word (they are parts of harmless words too). */
const WORDS = new Set([
  'ass', 'arse', 'fag', 'cum', 'tit', 'tits', 'sex', 'rape', 'cock', 'dick', 'spic', 'chink', 'pedo',
  'nonce', 'coon', 'kys', 'hoe', 'piss', 'boob', 'boobs', 'anal', 'anus', 'nig', 'heil',
]);
/** Names that would impersonate bots, staff or the UI. */
const RESERVED_ANYWHERE = ['kasseal', 'admin', 'moderator', 'testbot'];
const RESERVED_WORDS = new Set(['host', 'server', 'system', 'you', 'mod', 'staff', 'official', 'bot', 'bots']);

const LEET: Readonly<Record<string, string>> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '@': 'a', '$': 's', '!': 'i', '|': 'i' };

function fold(s: string): string {
  let out = '';
  for (const ch of s.toLowerCase()) out += LEET[ch] ?? ch;
  return out;
}

function squeeze(s: string): string {
  return s.replace(/(.)\1+/g, '$1');
}

/** True when the (already sanitised) name contains a refused word. */
export function isProfane(name: string): boolean {
  const folded = fold(name);
  const letters = folded.replace(/[^a-z]/g, '');
  const forms = [letters, squeeze(letters)];
  for (const f of forms) for (const stem of STEMS) if (f.includes(stem)) return true;
  const tokens = folded.split(/[^a-z]+/).filter(Boolean);
  for (const tok of [...tokens, letters]) if (WORDS.has(tok) || WORDS.has(squeeze(tok))) return true;
  return false;
}

function isReserved(name: string): boolean {
  const lower = name.toLowerCase();
  const plain = lower.replace(/[^a-z0-9]/g, '');
  if (/^bots?\d*$/.test(plain)) return true;
  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens[0] !== undefined && /^bots?\d*$/.test(tokens[0])) return true;
  for (const tok of tokens) if (RESERVED_WORDS.has(tok)) return true;
  const letters = fold(lower).replace(/[^a-z]/g, '');
  for (const r of RESERVED_ANYWHERE) if (letters.includes(r) || plain.includes(r)) return true;
  return false;
}

/** Sanitise and check a display name. */
export function checkName(raw: unknown): NameCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'empty' };
  if (raw.length > 200) return { ok: false, reason: 'too-long' };
  const name = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (name.length === 0) return { ok: false, reason: 'empty' };
  if (!ALLOWED.test(name)) return { ok: false, reason: 'bad-chars' };
  if (name.length < NAME_MIN) return { ok: false, reason: 'too-short' };
  if (name.length > NAME_MAX) return { ok: false, reason: 'too-long' };
  if (!/[A-Za-z0-9]/.test(name)) return { ok: false, reason: 'bad-chars' };
  if (isProfane(name)) return { ok: false, reason: 'profanity' };
  if (isReserved(name)) return { ok: false, reason: 'reserved' };
  return { ok: true, name };
}

/** Case-insensitive key for uniqueness inside a room. */
export function nameKey(name: string): string {
  return name.toLowerCase();
}
