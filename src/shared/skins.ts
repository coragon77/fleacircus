export type CharacterGender = 'm' | 'f';

export interface SkinDescriptor {
  index: number;
  gender: CharacterGender;
  name?: string;
}

export interface RosterCharacter extends SkinDescriptor {
  name: string;
}

/**
 * Canonical 18-character LimeZu roster order matching `ROSTER_18` in `scripts/build-assets.py`
 * and `characters[]` in `assets/generated/floor_manifest.json`, with clean human first names.
 */
export const DEFAULT_SKIN_ROSTER: readonly RosterCharacter[] = [
  { index: 0, gender: 'm', name: 'Adam' },
  { index: 1, gender: 'm', name: 'Alex' },
  { index: 2, gender: 'f', name: 'Amelia' },
  { index: 3, gender: 'm', name: 'Ash' },
  { index: 4, gender: 'm', name: 'Bob' },
  { index: 5, gender: 'm', name: 'Bruce' },
  { index: 6, gender: 'm', name: 'Carl' }, // Conference_man
  { index: 7, gender: 'f', name: 'Clara' }, // Conference_woman
  { index: 8, gender: 'm', name: 'Dan' },
  { index: 9, gender: 'm', name: 'Edward' },
  { index: 10, gender: 'f', name: 'Lucy' },
  { index: 11, gender: 'f', name: 'Molly' },
  { index: 12, gender: 'm', name: 'Josh' }, // Old_man_Josh
  { index: 13, gender: 'f', name: 'Jenny' }, // Old_woman_Jenny
  { index: 14, gender: 'm', name: 'Pier' },
  { index: 15, gender: 'm', name: 'Rob' },
  { index: 16, gender: 'm', name: 'Roki' },
  { index: 17, gender: 'm', name: 'Samuel' },
] as const;

/** Return the clean display first name for a roster skin index (falling back to manifest raw name). */
export function getRosterDisplayName(index: number, fallbackRawName?: string): string {
  const entry = DEFAULT_SKIN_ROSTER[index];
  if (entry) return entry.name;
  return fallbackRawName ? fallbackRawName.replaceAll('_', ' ').trim() : '';
}

/**
 * Pick an available character from `DEFAULT_SKIN_ROSTER` for name-less agent spawns.
 * Prefers a character whose name slug AND matching avatar skin are both free; falls back to
 * any character whose name slug is unused when skins are already taken by custom-named agents.
 * When `lastUsedByAgentId` is provided, candidates are ranked least-recently-used first
 * (never-used names first, tie-breaking by roster order) so recently closed names stay free.
 */
export function pickAvailableCharacter(
  usedIds: ReadonlySet<string>,
  usedSkins: ReadonlySet<number>,
  explicitSkin?: number | null,
  lastUsedByAgentId?: ReadonlyMap<string, number>,
): RosterCharacter | null {
  if (
    typeof explicitSkin === 'number' &&
    Number.isInteger(explicitSkin) &&
    explicitSkin >= 0 &&
    explicitSkin < DEFAULT_SKIN_ROSTER.length
  ) {
    const exact = DEFAULT_SKIN_ROSTER[explicitSkin];
    if (exact && !usedIds.has(exact.name.toLowerCase())) {
      return exact;
    }
  }
  const ordered = lastUsedByAgentId
    ? [...DEFAULT_SKIN_ROSTER].sort((a, b) => {
        const ta = lastUsedByAgentId.get(a.name.toLowerCase()) ?? 0;
        const tb = lastUsedByAgentId.get(b.name.toLowerCase()) ?? 0;
        return ta - tb || a.index - b.index;
      })
    : DEFAULT_SKIN_ROSTER;
  for (const ch of ordered) {
    if (!usedIds.has(ch.name.toLowerCase()) && !usedSkins.has(ch.index)) {
      return ch;
    }
  }
  for (const ch of ordered) {
    if (!usedIds.has(ch.name.toLowerCase())) {
      return ch;
    }
  }
  return null;
}

export const SKIN_COUNT = DEFAULT_SKIN_ROSTER.length;

// Disjoint common English, German, and The Office first names for gender-aware
// default avatar selection. Unisex / ambiguous names (e.g. alex, sam, jan, kim,
// robin, chris, ash, pat) are intentionally omitted so they hash neutrally.
const MALE_FIRST_NAMES = new Set([
  // The Office & LimeZu male cast
  'dwight',
  'jim',
  'michael',
  'kevin',
  'stanley',
  'oscar',
  'creed',
  'ryan',
  'toby',
  'andy',
  'darryl',
  'gabe',
  'mose',
  'robert',
  'david',
  'nate',
  'clark',
  'pete',
  'roy',
  'adam',
  'bob',
  'bruce',
  'dan',
  'edward',
  'josh',
  'pier',
  'rob',
  'roki',
  'samuel',
  // Common English & German male names
  'aaron',
  'albert',
  'alexander',
  'andreas',
  'andrew',
  'anthony',
  'anton',
  'arthur',
  'ben',
  'benjamin',
  'bernd',
  'billy',
  'bobby',
  'brad',
  'bradley',
  'brandon',
  'brian',
  'bruno',
  'bryan',
  'carl',
  'charles',
  'christian',
  'christoph',
  'christopher',
  'craig',
  'daniel',
  'dave',
  'dennis',
  'derek',
  'dieter',
  'dirk',
  'dominik',
  'donald',
  'douglas',
  'dylan',
  'emil',
  'eric',
  'erik',
  'ernst',
  'ethan',
  'eugene',
  'fabian',
  'felix',
  'florian',
  'frank',
  'franz',
  'fred',
  'friedrich',
  'gabriel',
  'gary',
  'georg',
  'george',
  'gerald',
  'gerhard',
  'greg',
  'gregor',
  'gregory',
  'guenter',
  'gunther',
  'hans',
  'harald',
  'harold',
  'harry',
  'heinz',
  'helmut',
  'henry',
  'herbert',
  'hermann',
  'holger',
  'horst',
  'hugo',
  'ian',
  'ivan',
  'jack',
  'jacob',
  'jakob',
  'james',
  'jason',
  'jeff',
  'jeffrey',
  'jens',
  'jeremy',
  'jerry',
  'jesse',
  'joachim',
  'joe',
  'joerg',
  'johannes',
  'john',
  'johnny',
  'jonas',
  'jonathan',
  'jose',
  'josef',
  'joseph',
  'joshua',
  'juergen',
  'julian',
  'justin',
  'kai',
  'karl',
  'keith',
  'ken',
  'kenneth',
  'klaus',
  'kyle',
  'lars',
  'larry',
  'lawrence',
  'leon',
  'liam',
  'logan',
  'lorenz',
  'louis',
  'lucas',
  'ludwig',
  'lukas',
  'luke',
  'manfred',
  'manuel',
  'marc',
  'marcel',
  'marco',
  'marcus',
  'mario',
  'mark',
  'markus',
  'martin',
  'mathias',
  'matt',
  'matteo',
  'matthew',
  'matthias',
  'max',
  'maximilian',
  'mike',
  'moritz',
  'nathan',
  'nicholas',
  'nick',
  'nico',
  'niklas',
  'nikolaus',
  'noah',
  'norbert',
  'olaf',
  'oliver',
  'otto',
  'owen',
  'pascal',
  'patrick',
  'paul',
  'peter',
  'philip',
  'philipp',
  'ralf',
  'ralph',
  'randy',
  'raymond',
  'reinhard',
  'rene',
  'richard',
  'roger',
  'roland',
  'rolf',
  'roman',
  'ronald',
  'rudolf',
  'russell',
  'scott',
  'sean',
  'sebastian',
  'siegfried',
  'simon',
  'stefan',
  'steffen',
  'stephan',
  'stephen',
  'steve',
  'steven',
  'sven',
  'theo',
  'thomas',
  'thorsten',
  'tim',
  'timo',
  'timothy',
  'tobias',
  'tom',
  'tyler',
  'udo',
  'ulrich',
  'uwe',
  'victor',
  'viktor',
  'vincent',
  'volker',
  'walter',
  'wayne',
  'werner',
  'wilhelm',
  'william',
  'willie',
  'wolfgang',
  'zachary',
]);

const FEMALE_FIRST_NAMES = new Set([
  // The Office & LimeZu female cast
  'pam',
  'pamela',
  'angela',
  'kelly',
  'phyllis',
  'meredith',
  'erin',
  'holly',
  'nellie',
  'karen',
  'carol',
  'amelia',
  'lucy',
  'molly',
  'jenny',
  // Common English & German female names
  'abigail',
  'alice',
  'alina',
  'amanda',
  'amber',
  'amy',
  'andrea',
  'angelika',
  'anja',
  'ann',
  'anna',
  'anne',
  'annika',
  'astrid',
  'barbara',
  'beate',
  'bettina',
  'betty',
  'beverly',
  'bianca',
  'birgit',
  'brenda',
  'brigitte',
  'brittany',
  'carina',
  'carolin',
  'caroline',
  'carolyn',
  'catherine',
  'celina',
  'charlotte',
  'cheryl',
  'chloe',
  'christa',
  'christiane',
  'christina',
  'christine',
  'claire',
  'clara',
  'claudia',
  'cynthia',
  'dagmar',
  'daniela',
  'danielle',
  'debra',
  'denise',
  'diana',
  'diane',
  'donna',
  'doris',
  'dorothy',
  'edith',
  'elena',
  'elizabeth',
  'elke',
  'ella',
  'emily',
  'emma',
  'erika',
  'eva',
  'evelyn',
  'frances',
  'franziska',
  'frieda',
  'gabriele',
  'gertrud',
  'gisela',
  'gloria',
  'grace',
  'greta',
  'hannah',
  'heather',
  'heike',
  'helen',
  'helena',
  'helga',
  'ines',
  'ingrid',
  'iris',
  'isabella',
  'jacqueline',
  'jana',
  'jane',
  'janice',
  'jasmin',
  'jean',
  'jennifer',
  'jessica',
  'joan',
  'johanna',
  'joyce',
  'judith',
  'judy',
  'julia',
  'julie',
  'karin',
  'kate',
  'katharina',
  'katherine',
  'kathleen',
  'kathryn',
  'katie',
  'katja',
  'katrin',
  'kerstin',
  'kimberly',
  'klara',
  'kristin',
  'larissa',
  'laura',
  'lauren',
  'lea',
  'lena',
  'leonie',
  'lilly',
  'linda',
  'lisa',
  'luisa',
  'madison',
  'maike',
  'manuela',
  'margaret',
  'maria',
  'marie',
  'marilyn',
  'marina',
  'marlene',
  'martha',
  'martina',
  'mary',
  'maya',
  'megan',
  'melanie',
  'melissa',
  'merle',
  'mia',
  'michelle',
  'miriam',
  'monika',
  'nadine',
  'natalie',
  'nicole',
  'nina',
  'nora',
  'olivia',
  'patricia',
  'paula',
  'petra',
  'pia',
  'rachel',
  'rebecca',
  'regina',
  'renate',
  'ruth',
  'sabine',
  'samantha',
  'sandra',
  'sara',
  'sarah',
  'sharon',
  'shirley',
  'silke',
  'simone',
  'sofia',
  'sonja',
  'sophia',
  'sophie',
  'stefanie',
  'stephanie',
  'susan',
  'susanne',
  'svenja',
  'tamara',
  'tanja',
  'teresa',
  'theresa',
  'ulrike',
  'ursula',
  'vanessa',
  'vera',
  'veronika',
  'victoria',
  'viktoria',
  'virginia',
  'wiebke',
  'zoe',
]);

/** Infer `'m' | 'f'` from an agent name or slug when the first word is a known first name. */
export function inferNameGender(nameOrId: string): CharacterGender | null {
  const match = nameOrId
    .trim()
    .toLowerCase()
    .match(/[a-z]+/);
  if (!match) return null;
  const first = match[0];
  if (MALE_FIRST_NAMES.has(first)) return 'm';
  if (FEMALE_FIRST_NAMES.has(first)) return 'f';
  return null;
}

export function fnv1aHash(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

/**
 * Pick a deterministic, collision-free default skin index for `nameOrId`.
 * Prefers skins matching `inferNameGender(nameOrId)` when available, falling
 * back to any free skin in the full roster if that gender's skins are all taken.
 */
export function pickDefaultSkin(
  nameOrId: string,
  skins: readonly SkinDescriptor[],
  used: ReadonlySet<number>,
): number {
  if (skins.length === 0) return 0;
  // Direct roster-name match first (e.g. "Lucy" -> Lucy's own portrait if free)
  const firstWord = nameOrId
    .trim()
    .toLowerCase()
    .match(/[a-z]+/)?.[0];
  if (firstWord) {
    for (const s of skins) {
      const rosterName = getRosterDisplayName(s.index, s.name).toLowerCase();
      if (rosterName === firstWord && !used.has(s.index)) {
        return s.index;
      }
    }
  }
  const hash = fnv1aHash(nameOrId);
  const gender = inferNameGender(nameOrId);
  if (gender) {
    const matching = skins.filter((s) => s.gender === gender);
    if (matching.length > 0) {
      const start = hash % matching.length;
      for (let probe = 0; probe < matching.length; probe++) {
        const entry = matching[(start + probe) % matching.length];
        if (entry && !used.has(entry.index)) return entry.index;
      }
    }
  }
  const start = hash % skins.length;
  for (let probe = 0; probe < skins.length; probe++) {
    const entry = skins[(start + probe) % skins.length];
    if (entry && !used.has(entry.index)) return entry.index;
  }
  return skins[start]?.index ?? 0;
}
