/**
 * parseWeekdayRule — detect which weekdays an offer is redeemable on from its
 * free text ("every Tuesday", "Mon–Thu", "weekends", "except Sundays").
 *
 * Deterministic, no LLM. Returns the sorted weekday numbers (0 = Sunday …
 * 6 = Saturday) with 1–6 entries, or `undefined` when the text has no rule,
 * the rule covers all 7 days, or the text contradicts itself (fail open).
 *
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC3)
 */

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;

/** Full names always count; abbreviations only in a list/range or after a cue. */
const FULL_NAMES: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const ABBREVIATIONS: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  tues: 2,
  wed: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  fri: 5,
  sat: 6,
};

const WEEKEND = [0, 6];
const WEEKDAYS = [1, 2, 3, 4, 5];

interface Token {
  start: number;
  end: number;
  /** Days this token stands for. */
  days: number[];
  /** Single named day (full name or abbreviation), as opposed to a group word. */
  single?: number;
  abbreviated: boolean;
}

// Longest alternatives first so "sunday" wins over "sun", "thurs" over "thu".
const TOKEN_RE = new RegExp(
  [
    "\\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\\b",
    "\\b(thurs|thur|tues|sun|mon|tue|wed|thu|fri|sat)s?\\b\\.?",
    "\\b(week\\s*-?\\s*ends?)\\b",
    "\\b(week\\s*-?\\s*days?)\\b",
  ].join("|"),
  "gi",
);

/** Text between two weekday tokens that joins them into one list/range. */
const JOINER_RE = /^[\s,]*(?:(&|and|or|\/|-|to|through|thru|till|until)[\s,]*)?$/i;
const RANGE_JOINERS = new Set(["-", "to", "through", "thru", "till", "until"]);

/** Words right before a lone abbreviation that make it a weekday. */
const ABBREVIATION_CUE_RE = /\b(?:every|on|only|excluding|except)\s*$/i;

/** Cue right before a segment that turns it into an exclusion. */
const EXCLUSION_CUE_RE =
  /\b(?:except|excluding|excl\.?|other\s+than|not\s+(?:valid|applicable|available)\s+on|not\s+on)\s*(?:(?:on|all|the|for)\s+)*$/i;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (m[1]) {
      // A full day name directly followed by a date ("Monday, 1st October")
      // names a calendar day, not a weekly rule.
      if (/^,?\s*\d{1,2}(?:st|nd|rd|th)?\b/i.test(text.slice(end))) continue;
      const day = FULL_NAMES[m[1].toLowerCase()]!;
      tokens.push({ start, end, days: [day], single: day, abbreviated: false });
    } else if (m[2]) {
      const day = ABBREVIATIONS[m[2].toLowerCase()]!;
      tokens.push({ start, end, days: [day], single: day, abbreviated: true });
    } else if (m[3]) {
      tokens.push({ start, end, days: WEEKEND, abbreviated: false });
    } else if (m[4]) {
      tokens.push({ start, end, days: WEEKDAYS, abbreviated: false });
    }
  }
  return tokens;
}

function expandRange(from: number, to: number): number[] {
  const days: number[] = [];
  let d = from;
  for (let i = 0; i < 7; i++) {
    days.push(d);
    if (d === to) break;
    d = (d + 1) % 7;
  }
  return days;
}

interface Segment {
  start: number;
  days: Set<number>;
  /** Days named individually (not via a range or a group word). */
  named: Set<number>;
}

function buildSegments(text: string, tokens: Token[]): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  while (i < tokens.length) {
    const group: Array<{ token: Token; joiner?: string }> = [{ token: tokens[i]! }];
    let j = i + 1;
    while (j < tokens.length) {
      const between = text.slice(tokens[j - 1]!.end, tokens[j]!.start);
      const jm = between.match(JOINER_RE);
      if (!jm) break;
      group.push({ token: tokens[j]!, joiner: jm[1]?.toLowerCase() });
      j++;
    }

    const first = group[0]!.token;
    const isLoneAbbreviation = group.length === 1 && first.abbreviated;
    if (!(isLoneAbbreviation && !ABBREVIATION_CUE_RE.test(text.slice(0, first.start)))) {
      const days = new Set<number>();
      const named = new Set<number>();
      for (let k = 0; k < group.length; k++) {
        const { token, joiner } = group[k]!;
        const prev = group[k - 1]?.token;
        if (
          joiner &&
          RANGE_JOINERS.has(joiner) &&
          prev?.single !== undefined &&
          token.single !== undefined
        ) {
          // Range: its start day was added as "named" on the previous step; it is
          // part of the range instead.
          named.delete(prev.single);
          for (const d of expandRange(prev.single, token.single)) days.add(d);
          continue;
        }
        token.days.forEach((d) => days.add(d));
        if (token.single !== undefined) named.add(token.single);
      }
      segments.push({ start: first.start, days, named });
    }
    i = j;
  }
  return segments;
}

export function parseWeekdayRule(text: string | undefined): number[] | undefined {
  if (!text || !text.trim()) return undefined;
  const normalized = text.replace(/[–—]/g, "-");

  const segments = buildSegments(normalized, tokenize(normalized));
  if (segments.length === 0) return undefined;

  const positive = new Set<number>();
  const named = new Set<number>();
  const excluded = new Set<number>();
  for (const seg of segments) {
    if (EXCLUSION_CUE_RE.test(normalized.slice(0, seg.start))) {
      seg.days.forEach((d) => excluded.add(d));
    } else {
      seg.days.forEach((d) => positive.add(d));
      seg.named.forEach((d) => named.add(d));
    }
  }

  // "every day except Thursdays, valid only on Thursdays" — fail open.
  for (const d of excluded) if (named.has(d)) return undefined;

  let base: number[];
  if (positive.size > 0) base = [...positive];
  else if (excluded.size > 0) base = [...ALL_DAYS];
  else return undefined;

  const result = [...new Set(base.filter((d) => !excluded.has(d)))].sort((a, b) => a - b);
  if (result.length === 0 || result.length === 7) return undefined;
  return result;
}

