/**
 * Chat word lists (data; edit freely, no other change needed). All lower case,
 * plain letters: the filter folds leetspeak, look-alike letters, spacing and
 * repeated letters before matching ("f u c k", "fuuuck", "5h1t" all match).
 *
 * - BLOCK_*: slurs and hate; the whole line is refused (and counts toward an auto-mute).
 * - MASK_*: swearing; the word is shown as f***.
 * - *_STEMS match inside a word ("fucking"), *_WORDS only as a whole word
 *   (plus a plural s/es), because they are parts of harmless words ("assassin").
 * - ALLOW: harmless words that contain a stem ("Scunthorpe", "therapist"); the
 *   allowed part is skipped before the stems are checked.
 * - BLOCK_PHRASES match across spaces in the whole line ("kill yourself").
 */

export const BLOCK_STEMS = [
  'nigger', 'nigga', 'niggah', 'faggot', 'kike', 'tranny', 'retard', 'wetback', 'raghead', 'beaner', 'chingchong',
  'hitler', 'nazi',
];
export const BLOCK_WORDS = ['fag', 'spic', 'chink', 'coon', 'gook', 'paki', 'kys', 'nig', 'heil', 'kkk', 'dyke'];
export const BLOCK_PHRASES = ['killyourself', 'killurself', 'gokillyourself', 'siegheil', 'gasthejews', 'whitepower', 'hangyourself'];

export const MASK_STEMS = [
  'fuck', 'fuk', 'fck', 'fvck', 'shit', 'cunt', 'bitch', 'whore', 'slut', 'wank', 'twat', 'dildo', 'jizz', 'porn',
  'pussy', 'asshole', 'bastard', 'motherf', 'cocksuck', 'blowjob', 'handjob', 'rapist', 'molest', 'penis', 'vagina',
  'dickhead', 'bollock',
];
export const MASK_WORDS = [
  'ass', 'arse', 'cum', 'tit', 'tits', 'cock', 'dick', 'piss', 'sex', 'rape', 'boob', 'boobs', 'anal', 'anus', 'hoe',
  'nonce', 'pedo', 'stfu', 'milf',
];

export const ALLOW = [
  'scunthorp', 'therapist', 'shiitake', 'shitake', 'matsushita', 'cocktail', 'hancock', 'peacock', 'cockpit', 'cockroach',
  'cockatoo', 'cockatiel', 'snigger', 'penistone', 'retardant', 'swank', 'pussycat', 'pussywillow', 'kikeriki', 'fukushima',
  'bassist', 'grape', 'drape', 'scrape', 'skyscraper', 'dickens', 'nazir', 'arsenal',
];
