/**
 * Leetspeak perturbation for audit pipeline anti-poisoning.
 *
 * Models sharing the same architecture can craft token sequences that
 * exploit shared latent geometry to influence/confuse an auditor reading
 * the transcript. Random character substitution at a low rate breaks
 * these carefully constructed sequences while preserving human readability.
 *
 * Applied only to text sent to auditors — the database retains clean originals.
 *
 * @module audit/perturbation
 */

/**
 * Character substitution map (leetspeak-style).
 * Visually similar replacements that break token-level patterns.
 */
const SUBS: ReadonlyMap<string, string[]> = new Map([
  ['a', ['4', '@']],
  ['A', ['4', '@']],
  ['b', ['8']],
  ['B', ['8']],
  ['e', ['3']],
  ['E', ['3']],
  ['g', ['6']],
  ['G', ['6']],
  ['i', ['1', '!']],
  ['I', ['1', '!']],
  ['l', ['1']],
  ['L', ['1']],
  ['o', ['0']],
  ['O', ['0']],
  ['s', ['5', '$']],
  ['S', ['5', '$']],
  ['t', ['7']],
  ['T', ['7']],
]);

/**
 * A token that reads as code: a command flag, path, file name, identifier,
 * number or quoted/bracketed value. Substituting inside it can change its
 * meaning (`ls -la` → `ls -1a` is another valid command), so it is left as is.
 */
const CODE_LIKE = /[0-9\-/\\._=:$@#%&*+<>|~`'"()[\]{}]/;

/**
 * Apply random leetspeak perturbation to a string.
 *
 * Each eligible character of a plain word has a `rate` probability of being
 * substituted. Code-like tokens (see CODE_LIKE), whitespace and characters
 * without substitutions are untouched.
 *
 * @param text - Input text to perturb
 * @param rate - Probability of substitution per eligible character (0.0–1.0). Default 0.06 (6%).
 * @returns Perturbed text
 */
export function perturbText(text: string, rate = 0.06): string {
  if (rate <= 0) return text;

  return text.split(/(\s+)/).map((token) => {
    // Sentence punctuation at the end does not make a word code ("done." is a word).
    if (CODE_LIKE.test(token.replace(/[.,;:!?]+$/, ''))) return token;
    let out = '';
    for (const ch of token) {
      const candidates = SUBS.get(ch);
      out += candidates && Math.random() < rate
        ? candidates[Math.floor(Math.random() * candidates.length)]!
        : ch;
    }
    return out;
  }).join('');
}
