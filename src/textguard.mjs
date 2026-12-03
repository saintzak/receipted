// Shared text checks for the report narrative and for Ask answers: where may a number appear?

/** Any numeric character in any script (ASCII, full-width, Arabic-Indic, superscripts, fractions such as "½"). */
export const NUMERIC_CHAR = /\p{N}/u;

/** Number words and magnitudes a model could use to state an amount without typing a digit. */
export const NUMBER_WORDS = /\b(eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|hundreds|thousand|thousands|million|millions|billion|billions|trillion|dozen|dozens|percent|half|double|triple|tenfold)\b/i;

/**
 * Removes allowed literal names (wallet address, token symbols) before looking for stray numbers.
 * Only names that contain a letter count: a token whose symbol is "$5,000,000" or "99.9%" must not become
 * a way to put that number in the text.
 */
export function stripEntities(text, entities = []) {
  let out = String(text).normalize("NFKC");
  const names = [...new Set((Array.isArray(entities) ? entities : []).filter((e) => typeof e === "string" && /\p{L}/u.test(e)))];
  for (const e of names.sort((a, b) => b.length - a.length)) out = out.split(e.normalize("NFKC")).join(" ");
  return out;
}

/** Numeric runs left after placeholders and entities are removed (used only to say THAT one exists, never echoed). */
export const strayNumbers = (text) => text.match(/\p{N}[\p{N}.,]*/gu) ?? [];
