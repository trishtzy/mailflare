export const ALIAS_LABEL_MAX = 100;
export const ALIAS_LOCAL_PART_PATTERN = /^[a-zA-Z0-9._%+-]+$/;

/** The proquint alphabets (https://arxiv.org/html/0901.4016): 4 bits a consonant, 2 bits a vowel. */
const CONSONANTS = "bdfghjklmnprstvz";
const VOWELS = "aiou";
const GENERATED_ALIAS_GROUPS = 3;

/** What a generated address looks like: three pronounceable five-letter groups. */
export const GENERATED_ALIAS_PATTERN = /^[bdfghjklmnprstvz][aiou][bdfghjklmnprstvz][aiou][bdfghjklmnprstvz](?:-[bdfghjklmnprstvz][aiou][bdfghjklmnprstvz][aiou][bdfghjklmnprstvz]){2}$/;

/** 16 bits as a proquint: consonant, vowel, consonant, vowel, consonant. */
export function proquint(value: number): string {
	return CONSONANTS[(value >> 12) & 15]
		+ VOWELS[(value >> 10) & 3]
		+ CONSONANTS[(value >> 6) & 15]
		+ VOWELS[(value >> 4) & 3]
		+ CONSONANTS[value & 15];
}

/**
 * A random local part for a disposable alias, such as `lusab-babad-gutih`: 48
 * random bits written as three proquints, so it can be read aloud and typed
 * without a word list. Every 16-bit value has its own proquint, so nothing is
 * biased and nothing drawn again. Hyphens join the groups because routing
 * ignores dots and everything from a `+` on (`normalizeRecipientLocalPart`),
 * so either would let two generated addresses mean the same one.
 */
export function generateAliasLocalPart(
	random: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): string {
	const bytes = random(new Uint8Array(GENERATED_ALIAS_GROUPS * 2));
	const groups: string[] = [];
	for (let index = 0; index < GENERATED_ALIAS_GROUPS; index++) {
		groups.push(proquint((bytes[index * 2] << 8) | bytes[index * 2 + 1]));
	}
	return groups.join("-");
}

/** A note as stored: one line, trimmed, capped; empty means none. */
export function normalizeAliasLabel(value: string | null | undefined): string | null {
	const label = (value ?? "").replace(/\s+/g, " ").trim().slice(0, ALIAS_LABEL_MAX);
	return label || null;
}
