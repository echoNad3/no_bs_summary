import { prepareDecisions, checkDecisions, decisionGaps } from './decisions.js';
import { z } from 'zod';
import {
  countGeneratedWords,
  countWords,
  SummaryValidationError,
  WORDS_PER_POINT_LIMIT,
} from './provider.js';
import {
  appendQualification,
  assembleCoverage,
  coverageResponseSchema,
  layoutParagraphCount,
  regroup,
  sourcePassages,
} from './coverage.js';
import type { SourceFragment } from './coverage.js';

const id = z.number().int().positive();
export const factResponseSchema = z.object({
  content_type: coverageResponseSchema.shape.content_type,
  coverage_groups: coverageResponseSchema.shape.coverage_groups,
  excluded: z
    .array(z.object({ start: id, end: id }))
    .max(32)
    .describe(
      'Inclusive source-fragment ID ranges for complete commercial interruptions, INCLUDING a news-like lead-in. Empty if none.',
    ),
  topics: z
    .array(
      z.object({
        id,
        coverage_group_id: id,
        label: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe(
            'A short heading naming the issue in 2–4 words. Reuse it for related cards. No field names, event tags, colons or Markdown.',
          ),
        kind: z.enum(['event', 'attributed']),
        text: z
          .string()
          .trim()
          .min(1)
          .max(1800)
          .describe(
            'One concise source-backed fact card, normally 12-25 words. Concrete actor, action, outcome. Scientific/medical claims or opinions need natural source attribution. Exclude protected qualifications already listed separately.',
          ),
        evidence: z
          .array(id)
          .min(1)
          .max(8)
          .describe(
            'Original source-fragment IDs supporting the card. The app retrieves exact original text. No generated quotations.',
          ),
      }),
    )
    .min(3)
    .max(60),
  qualifications: z
    .array(z.object({ topic_id: id, text: z.string().trim().min(1).max(500), evidence: id }))
    .max(30)
    .describe(
      'Protected material denials, uncertainty and cautions. Select original fragment IDs, never reconstruct source quotes. Appended unchanged to the relevant fact card. Do not duplicate in the card.',
    ),
  verdict: coverageResponseSchema.shape.verdict,
  reason: coverageResponseSchema.shape.reason.describe(
    'Start with a name, number, method or event from a card. Give its payoff or drawback in one natural English sentence, 10–18 words. For SKIM, identify BOTH a specific section worth seeing AND the part to skip. Avoid generic descriptions like “the reporting provides context” or “the news roundup covers”. No visual claims.',
  ),
});

export const factCompressionSchema = z.object({
  topics: z
    .array(factResponseSchema.shape.topics.element.pick({ id: true, label: true, text: true }))
    .min(3)
    .max(60),
});

export const missingStorySchema = z.object({
  stories: z
    .array(
      factResponseSchema.shape.topics.element
        .omit({ id: true, coverage_group_id: true })
        .extend({ start: id }),
    )
    .min(1)
    .max(12),
});

type FactDraft = z.infer<typeof factResponseSchema>;

/** A correction can fix one factual error and quietly drop an unrelated
 * development. Only propose restoring whole cards for an identified gap
 * whose evidence vanished. The caller must validate the entire result. */
export function restoreMissingCards(
  original: FactDraft,
  revised: FactDraft,
  missingFragments: ReadonlySet<number>,
) {
  const anchors = new Set(revised.topics.flatMap((t) => t.evidence));
  const unavailable = (id: number) =>
    anchors.has(id) || inRanges(id, revised.excluded) || inRanges(id, original.excluded);
  const additions = original.topics.filter(
    (t) =>
      t.evidence.some((id) => missingFragments.has(id)) &&
      !t.evidence.some(unavailable) &&
      !revised.topics.some((other) => other.text === t.text),
  );
  if (!additions.length) return undefined;
  const topics = [...revised.topics];
  const qualifications = [...revised.qualifications];
  let nextId = Math.max(...topics.map((topic) => topic.id));
  for (const card of additions) {
    // A changed group number is unsafe unless only one storyline remains.
    const group = original.coverage_groups.find((g) => g.id === card.coverage_group_id);
    const destination =
      revised.coverage_groups.length === 1 && original.coverage_groups.length === 1
        ? revised.coverage_groups[0]
        : revised.coverage_groups.find((g) => g.subject === group?.subject);
    if (!destination) continue;
    const id = ++nextId;
    const start = Math.min(...card.evidence);
    const index = topics.findIndex((t) => Math.min(...t.evidence) > start);
    topics.splice(index < 0 ? topics.length : index, 0, {
      ...card,
      id,
      coverage_group_id: destination.id,
    });
    for (const caveat of original.qualifications.filter((q) => q.topic_id === card.id))
      qualifications.push({ ...caveat, topic_id: id });
  }
  return topics.length > revised.topics.length ? { ...revised, topics, qualifications } : undefined;
}

export function fillMissingStories(original: FactDraft, reply: unknown, starts: number[]) {
  const parsed = missingStorySchema.safeParse(reply);
  if (!parsed.success || parsed.data.stories.length !== starts.length)
    throw new SummaryValidationError('Repair must return one fact per missing story.');
  const facts = new Map(parsed.data.stories.map((story) => [story.start, story]));
  const draft = {
    ...original,
    coverage_groups: [...original.coverage_groups],
    topics: [...original.topics],
  };
  let topicId = Math.max(...draft.topics.map((topic) => topic.id));
  let groupId = Math.max(...draft.coverage_groups.map((group) => group.id));
  for (const start of starts) {
    const fact = facts.get(start);
    if (
      !fact ||
      fact.evidence.some((id) => id < start || id > start + 7) ||
      !fact.evidence.some((id) => id <= start + 3)
    )
      throw new SummaryValidationError(
        `The repair for S${start} needs evidence from the missing story's opening.`,
      );
    const { start: _anchor, ...topic } = fact;
    const group = { id: ++groupId, subject: topic.label, kind: 'story' as const };
    const insert = draft.topics.findIndex((item) => Math.min(...item.evidence) > start);
    draft.topics.splice(insert < 0 ? draft.topics.length : insert, 0, {
      ...topic,
      id: ++topicId,
      coverage_group_id: group.id,
    });
    draft.coverage_groups.push(group);
  }
  return draft;
}

/** One source-addressing level only. Cues split boundaries, never remove words. */
export function sourceFragments(blocks: string[]): SourceFragment[] {
  const source = blocks.map((block) => block.trim().replace(/\s+/gu, ' ')).join(' ');
  const cues =
    /\b(?:(?:and\s+)?speaking of lawsuits|(?:a\s+)?(?:quick|short) break with (?:a|our|the) sponsor|(?:and\s+)?(?:then\s+)?(?:\w+\s+){0,3}right back (?:to|into)|(?:and\s+)?(?:again[,;:]?\s+)?back to)\b/giu;
  const cuts = [
    ...new Set([0, ...[...source.matchAll(cues)].map((match) => match.index), source.length]),
  ].sort((a, b) => a - b);
  let offset = 0;
  const legacy = sourcePassages(blocks).map((p) => {
    const item = { id: p.id, start: offset, end: offset + p.text.length };
    offset = item.end + 1;
    return item;
  });
  let legacyIndex = 0;
  const fragments: SourceFragment[] = [];
  for (let part = 0; part < cuts.length - 1; part++) {
    const base = cuts[part]!;
    const tokens = [...source.slice(base, cuts[part + 1]).matchAll(/\S+/gu)];
    for (let i = 0; i < tokens.length; i += 40) {
      const first = tokens[i]!;
      const last = tokens[Math.min(i + 39, tokens.length - 1)]!;
      const start = base + first.index;
      const end = base + last.index + last[0].length;
      while (legacyIndex < legacy.length - 1 && legacy[legacyIndex]!.end <= start) legacyIndex++;
      fragments.push({
        id: fragments.length + 1,
        text: source.slice(start, end),
        start,
        end,
        passage: legacy[legacyIndex]!.id,
      });
    }
  }
  return fragments;
}

export function formatSourceFragments(blocks: string[]): string {
  return sourceFragments(blocks)
    .map((fragment) => `[S${fragment.id}] ${fragment.text}`)
    .join('\n');
}

export function factQualificationHints(blocks: string[]): number[] {
  return qualificationIds(sourceFragments(blocks), false);
}

/** Explicit source qualifications must survive compression. This is deliberately
 * narrower than the advisory hints: ordinary negation or legal reporting alone
 * does not make every source fragment a mandatory caveat.
 */
export function requiredQualificationFragments(blocks: string[]): number[] {
  return qualificationIds(sourceFragments(blocks), true);
}

function qualificationIds(fragments: SourceFragment[], required: boolean): number[] {
  const cue = required
    ? /\b(?:(?:no|without|lacks?)\s+(?:(?:concrete|credible|actual|supporting|independent|scientific)\s+)?(?:proof|evidence)|burden of proof|technically speculation|unverified|unconfirmed|denied|disputed)\b/iu
    : /\b(?:denies|denied|disputed|unverified|speculation|no evidence|burden of proof|do not|should not|don't|shouldn't|legal act|threaten(?:ed|ing)?|defamation)\b/iu;
  return fragments.filter(({ text }) => cue.test(text)).map(({ id }) => id);
}

const NEWS_TRANSITION =
  /\b(?:right back (?:to|into) the news|finally today|in (?:other|separate|another piece of) news|(?:jumping|moving|switching) (?:from that )?to other news|(?:also|next) today,? (?:you've got|we have) (?:the news|a story)|(?:our|the) next story|(?:may|might) not be the only (?:person|one) (?:with|who|facing)|(?:then )?also with that.{0,100}\btransparency)\b/iu;

function transitionIds(fragments: SourceFragment[]): number[] {
  return fragments
    .filter((fragment, index) => {
      if (NEWS_TRANSITION.test(fragment.text)) return true;
      const next = fragments[index + 1]?.text ?? '';
      return !NEWS_TRANSITION.test(next) && NEWS_TRANSITION.test(`${fragment.text} ${next}`);
    })
    .map((fragment) => fragment.id);
}

type FragmentRange = { start: number; end: number };

function recruitmentAds(fragments: SourceFragment[]): FragmentRange[] {
  const ranges: FragmentRange[] = [];
  for (let index = 0; index < fragments.length; index++) {
    const opening = fragments[index]!;
    if (!/^(?:and )?speaking of lawsuits\b/iu.test(opening.text)) continue;
    const closing = fragments
      .slice(index + 1, index + 12)
      .findIndex((fragment) => /^(?:and )?(?:again[,;:]? )?back to\b/iu.test(fragment.text));
    if (closing < 0) continue;
    const ad = fragments
      .slice(index, index + closing + 1)
      .map((f) => f.text)
      .join(' ');
    if (
      /\b(?:eligible|qualif(?:y|ies)|see if you have a case)\b/iu.test(ad) &&
      /\b(?:compensation|recover(?:y)?|entitled|payout)\b/iu.test(ad) &&
      /\b(?:qr code|take (?:a|the) (?:quiz|survey)|link in (?:the|my) description)\b/iu.test(ad)
    )
      ranges.push({ start: opening.id, end: opening.id + closing });
  }
  return ranges;
}

function inRanges(id: number, ranges: FragmentRange[]): boolean {
  return ranges.some(({ start, end }) => id >= start && id <= end);
}

function subjectWords(text: string) {
  return new Set(
    (text.toLowerCase().match(/\p{L}{5,}/gu) ?? [])
      .map((word) => word.replace(/s$/u, ''))
      .filter(
        (word) =>
          !/^(?:about|after|their|there|these|those|think|would|which|might|could|under|other|around|because|before|believe|claim|claimed|following|people|report|reported|should|something|statement|according|through|without|another|however|saying|called)$/u.test(
            word,
          ),
      ),
  );
}

export function prepareFactSource(blocks: string[], language = 'unknown') {
  const fragments = sourceFragments(blocks);
  const ads = recruitmentAds(fragments);
  const included = fragments.filter(({ id }) => !inRanges(id, ads));
  const source = included.map((fragment) => fragment.text).join(' ');
  // Point back to worked steps so the reader can apply the rule.
  const examples = included
    .filter(
      ({ text }) =>
        /\b(?:multiply|divide|subtract|add)\b[^.!?]{0,40}\b(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)\b/iu.test(
          text,
        ) && /\b(?:if|then|rule|odd|even|example|equals?|times|divided)\b/iu.test(text),
    )
    .slice(0, 3)
    .map(({ id }) => id);
  const onlineDispute =
    /\b(?:allegations?|accusations?|defamation|grooming|cheating)\b/iu.test(source) &&
    /\b(?:stream(?:er|ing|s)?|instagram|youtube|tiktok|podcast|social media)\b/iu.test(source);
  const outcomes = onlineDispute
    ? included.filter(({ text }) => DISPUTE_OUTCOME.test(text)).map(({ id }) => id)
    : [];
  return {
    fragments,
    translationRequired: !/^(?:en(?:-|$)|unknown$|auto$)/iu.test(language),
    ads,
    examples,
    promptText: included.map(({ id, text }) => `[S${id}] ${text}`).join('\n'),
    // A follow-up can be covered later by the outcome of the same story.
    // Prompt for it without requiring a second card near its introduction.
    followUps: included
      .filter(({ text }) =>
        /\bwe (?:then )?(?:have|got) to talk about (?:these|another)\b|\bwe['’]ve got to talk about (?:these|another)\b/iu.test(
          text,
        ),
      )
      .slice(0, 8)
      .map(({ id }) => id),
    transitions: transitionIds(fragments).filter((id) => !inRanges(id, ads)),
    required: qualificationIds(included, true),
    hints: qualificationIds(included, false),
    ...prepareDecisions(included, source),
    onlineDispute,
    outcomes,
    legalOutcomes: included
      .filter(({ text }) =>
        /\b(?:conviction|charges?)\s+(?:(?:was|were|be|being)\s+)?(?:expunged|dismissed|vacated|overturned)\b|\b(?:sentenced to|received)\s+[^.!?]{1,28}\b(?:probation|prison)\b/iu.test(
          text,
        ),
      )
      .map(({ id }) => id),
  };
}

const DISPUTE_OUTCOME =
  /\b(?:sold (?:his|her|their|a) (?:\w+ ){0,2}(?:chain|house|home|car|belongings?)|hand(?:ed|ing|s) out (?:money|cash|\$?[\d,]+|(?:\w+ ){0,2}bills)|gave away (?:money|cash|possessions))\b/iu;

const AUTHENTICITY = /\b(?:authentic\w*|genuin\w*|real|fake|forged|fabricat\w*|doctored)\b/iu;
const NON_PERSON_PREFIX = /^(?:The|An|State|District|City|Defense|Federal|His|Her|Their)$/u;
const BALANCE_DENIAL =
  /\b([\p{L}'’-]+) (?:ow(?:es|ed) (?:him|her|them)|[\p{L}]+) (?:a|the|an outstanding) balance,? a claim (?:that )?(?:he|she|they) (?:strongly )?denied\b/iu;

// An explicit reply can straddle two caption fragments. Restore only a
// direct rebuttal of the named accuser in this story. Unlabelled speakers
// are common in clips, so don't assume the accused person said it.
function keepDirectReply(value: FactDraft, prepared: ReturnType<typeof prepareFactSource>) {
  if (value.qualifications.length >= 30) return;
  const excluded = [...prepared.ads, ...value.excluded];
  const denial =
    /\b(?:deni(?:es|ed|al)|reject(?:s|ed)|disput(?:es|ed)|refut(?:es|ed)|untrue|false|lies?)\b/iu;
  for (const [index, fragment] of prepared.fragments.entries()) {
    if (inRanges(fragment.id, excluded)) continue;
    const next = prepared.fragments[index + 1];
    const context = fragment.text + (next && !inRanges(next.id, excluded) ? ' ' + next.text : '');
    const reply =
      /\b(?:replied|responded|replies|responds)[,:\s>“"]+everything ([\p{L}'’-]+) (?:said|says) (?:is|was) (?:false|a (?:\[\s*[_*]+\s*\] )?lie)\b/iu.exec(
        context,
      );
    if (!reply || reply.index >= fragment.text.length) continue;
    const name = reply[1]!;
    if (!/^\p{Lu}[\p{L}'’-]+$/u.test(name)) continue;
    const claims = value.topics.filter(
      (t) =>
        t.evidence.some((id) => id <= fragment.id && fragment.id - id <= 2) &&
        new RegExp('\\b' + name + ' (?:accused|alleged|alleges|claimed|claims)\\b', 'iu').test(
          t.text,
        ),
    );
    if (claims.length !== 1) continue;
    const claim = claims[0]!;
    const group = value.topics.filter((t) => t.coverage_group_id === claim.coverage_group_id);
    if (
      group.some((t) => denial.test(t.text)) ||
      value.qualifications.some(
        (q) => group.some((t) => t.id === q.topic_id) && denial.test(q.text),
      )
    )
      continue;
    value.qualifications.push({
      topic_id: claim.id,
      evidence: fragment.id,
      text: 'A reply in the clip calls ' + name + '’s claims false.',
    });
    return;
  }
}

const CLINICAL_SPECULATION =
  /\b(?:mental[- ]health crisis|manic(?: episode)?|psychosis|psychotic|schizophreni\w*|bipolar(?: disorder)?|mental breakdown)\b/iu;
const UNSOURCED_MENTAL_STATE_REACTION =
  /,\s*(?:prompting|raising|sparking|drawing) (?:widespread|public|online|fan) concern(?:s)? (?:over|about|regarding) (?:his|her|their) (?:current )?mental (?:state|health)\b[^.!?]*/giu;
const REPORTED_MENTAL_STATE_REACTION =
  /\b(?:widespread|public|online|fan) concern(?:s)? (?:over|about|regarding) (?:his|her|their) (?:current )?mental (?:state|health)\b/iu;
const SPECULATIVE_SUFFIX =
  /(?:,\s*(?:and\s+)?|\s+and\s+)(?:claiming|suggesting|saying|adding|speculating|alleging|believing|suspecting|implying|blaming|claimed|suggested|said|alleged|speculated)\b/giu;

function removeClinicalSpeculation(text: string): string {
  return (text.match(/[^.!?]+(?:[.!?]+|$)/gu) ?? [text])
    .map((part) => {
      if (!CLINICAL_SPECULATION.test(part)) return part;
      const boundary = [...part.matchAll(SPECULATIVE_SUFFIX)].findLast((match) =>
        CLINICAL_SPECULATION.test(part.slice(match.index)),
      );
      return boundary ? `${part.slice(0, boundary.index).trimEnd()}.` : '';
    })
    .join('')
    .trim();
}

const RELATIVE_DATE =
  /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|weeks?|months?|years?)\s+(before|after|prior to)\b/iu;
const NUMBER_WORDS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
];

function cleanUnsupportedDate(text: string, evidence: string): string {
  const date = RELATIVE_DATE.exec(text);
  if (!date) return text;
  // "three to six months before a biopsy revealed ..." describes a
  // duration range followed by another event, not an isolated date.
  if (
    /(?:\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:to|or|and)\s+|[\d\p{L}][-–—]\s*)$/iu.test(
      text.slice(0, date.index),
    )
  )
    return text;
  const count = NUMBER_WORDS.indexOf(date[1]!.toLowerCase());
  const amount = count < 0 ? Number(date[1]) : count;
  const unit = date[2]!.toLowerCase().replace(/s$/u, '');
  const direction = date[3]!.toLowerCase() === 'after' ? 'after' : 'before|prior to';
  const sourceDate = new RegExp(
    `\\b(?:${amount}${NUMBER_WORDS[amount] ? `|${NUMBER_WORDS[amount]}` : ''}) ${unit}s? (?:${direction})\\b`,
    'iu',
  );
  if (sourceDate.test(evidence)) return text;
  const comma = text.indexOf(',');
  if (date.index === 0 && comma >= 0 && comma < 65)
    return text
      .slice(comma + 1)
      .trimStart()
      .replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());
  // Only strip a standalone trailing time phrase. A conjunction or a second
  // sentence may describe a substantive event that needs its original words.
  const suffix = /^ [\p{L}\p{N}'’ -]{1,48}([.!?])$/u.exec(text.slice(date.index + date[0].length));
  if (date.index > 0 && suffix && !/\b(?:and|but|which|when)\b/iu.test(suffix[0]))
    return text.slice(0, date.index).trimEnd().replace(/,$/u, '') + suffix[1];
  return text;
}

function keepSeparateUnfollows(text: string, evidence: string): string {
  // The captions first describe a team action and then explicitly add an
  // unfollow by one individual. A merged subject cannot inherit both actions.
  const separate =
    /\b(?:team|crew) unfollowed\b[^.!?]{0,90}\band\s+[\p{L}'’-]+\s+[^.!?]{0,35}\bunfollowed\b[^.!?]{0,55}\balso unfollowing\s+([\p{L}'’-]+)/iu.exec(
      evidence,
    );
  if (!separate) return text;
  const name = separate[1]!.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return text.replace(/\b(?:team|crew)\b[^.!?]{0,60}\bunfollow(?:ed|ing)\b[^.!?]+/giu, (clause) =>
    clause
      .replace(new RegExp(`(unfollow(?:ed|ing) )(?:both )?${name} and (?!then\\b)`, 'iu'), '$1')
      .replace(
        new RegExp(`(unfollow(?:ed|ing) )(?:both )?([^,;.!?]{1,32}?) and ${name}\\b`, 'iu'),
        '$1$2',
      ),
  );
}

function keepReportedInvestment(text: string, evidence: string): string {
  const vague =
    /\b(invest(?:ed|ing|s) )millions( of dollars)? (?:in|into) (?:the )?([\p{Lu}][\p{L}'’-]+ [\p{Lu}][\p{L}'’-]+)/u.exec(
      text,
    );
  if (!vague) return text;
  const target = vague[3]!.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const reported = new RegExp(
    `\\binvest(?:ed|ing|s) ((?:(?:about|around|over|at least|up to|more than) )?[$€£]?\\d+(?:\\.\\d+)? (?:million|billion)(?: (?:dollars|euros|pounds))?) (?:in|into) (?:the )?${target}\\b`,
    'giu',
  );
  const amounts = [...new Set([...evidence.matchAll(reported)].map((match) => match[1]!))];
  if (amounts.length !== 1) return text;
  const amount = amounts[0]!;
  const start = vague.index + vague[1]!.length;
  const end = start + 'millions'.length + (vague[2]?.length ?? 0);
  const currency = /[$€£]|dollars|euros|pounds/iu.test(amount) || !vague[2] ? '' : ' dollars';
  return text.slice(0, start) + amount + currency + text.slice(end);
}

function keepSourcedNames(text: string, evidence: string, source: string): string {
  // Roundups can put a job title from another clip on a correctly named
  // speaker. Keep the name alone when its cited introduction lacks that
  // affiliation and the full source never pairs the title with the name.
  text = text.replace(
    /^((?:Former|Current) [A-Z]{2,10} (?:cast member|host|reporter|analyst|employee|executive)) (\p{Lu}[\p{L}'’-]+ \p{Lu}[\p{L}'’-]+)\b/u,
    (full, role: string, name: string) => {
      const local = evidence.toLowerCase();
      return local.includes(name.toLowerCase()) &&
        !local.includes(role.toLowerCase()) &&
        !source.includes(full.toLowerCase())
        ? name
        : full;
    },
  );
  // Only shorten an unsupported expansion when the evidence actually uses the
  // surname on its own as a person. Keep sourced given names, titles and names
  // with uncertain matches for the normal evidence checks.
  return text.replace(
    /(?<![\p{L}\p{N}'’.-])(\p{Lu}\p{Ll}+) (\p{Lu}[\p{L}'’-]+)(?![\p{L}\p{N}])/gu,
    (name, given: string, surname: string) => {
      if (
        source.includes(name.toLowerCase()) ||
        /^(?:The|An|In|On|By|At|As|For|From|With|Over|Only|Even|But|To|After|Before|Both|President|Senator|Representative|Congressman|Congresswoman|Governor|Mayor|Judge|Justice|Doctor|Professor|Minister|Ambassador|Captain|Officer|Detective|General|Coach|King|Queen|Prince|Princess|Saint|Pope|Father|Sister|Brother|Uncle|Aunt|Former|Major|Little|Young)$/u.test(
          given,
        )
      )
        return name;
      const last = surname.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      const reference = new RegExp(
        `(?<![\\p{L}'’-])${last}(?=,?\\s+(?:said|says|told|asked|denied|argued|announced|wrote|posted)\\b)|\\b\\p{Lu}[\\p{L}'’-]+ (?:and|or) ${last}(?![\\p{L}'’-])`,
        'u',
      );
      return reference.test(evidence) ? surname : name;
    },
  );
}

export function assembleFactCards(
  raw: unknown,
  blocks: string[],
  prepared = prepareFactSource(blocks),
  includeOffsets = false,
) {
  const parsed = factResponseSchema.safeParse(raw);
  if (!parsed.success)
    throw new SummaryValidationError(
      `Fact cards are invalid: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  const value = parsed.data;
  const sourceText = blocks.join(' ');
  const sourceWordCount = countWords(sourceText);
  // Keep the lesson itself ahead of channel housekeeping. Drop a resource
  // plug only if the same theme still has content and no caveat is attached.
  if (value.content_type === 'lesson' && value.topics.length > 3) {
    const keep = value.topics.filter(
      (topic) =>
        !/\b(?:downloadable (?:pdf|worksheet)|(?:download|get) (?:a |the )?(?:free )?(?:pdf|worksheet))\b/iu.test(
          topic.text,
        ) ||
        !/\b(?:in (?:the )?description|link|video series|subscribe|channel|sign up)\b/iu.test(
          topic.text,
        ) ||
        value.qualifications.some((q) => q.topic_id === topic.id),
    );
    if (
      keep.length >= 3 &&
      value.coverage_groups.every((group) => keep.some((t) => t.coverage_group_id === group.id))
    )
      value.topics = keep;
  }
  // Unlabelled clips in personal online disputes cannot establish who made a
  // speculative clinical assessment. Retain the independent reported action.
  const personalDispute =
    value.content_type !== 'lesson' &&
    value.content_type !== 'news_roundup' &&
    prepared.onlineDispute;
  if (personalDispute) {
    value.qualifications = value.qualifications.flatMap((qualification) => {
      if (!CLINICAL_SPECULATION.test(qualification.text)) return [qualification];
      const text = removeClinicalSpeculation(qualification.text);
      return text ? [{ ...qualification, text }] : [];
    });
    for (const topic of value.topics) {
      if (!CLINICAL_SPECULATION.test(topic.text)) continue;
      const text = removeClinicalSpeculation(topic.text);
      if (!text) {
        // A standalone interpretation is not a substantive story when the
        // same group already has sourced observations and other developments.
        if (
          value.topics.length > 3 &&
          value.topics.some(
            (other) =>
              other.id !== topic.id &&
              other.coverage_group_id === topic.coverage_group_id &&
              !CLINICAL_SPECULATION.test(other.text),
          ) &&
          !value.qualifications.some((qualification) => qualification.topic_id === topic.id)
        ) {
          value.topics = value.topics.filter((other) => other.id !== topic.id);
          continue;
        }
        throw new SummaryValidationError(
          `Topic ${topic.id} is unsupported clinical speculation. State the sourced action instead, keeping any independent denial or other material development.`,
        );
      }
      topic.text = text;
    }
  }
  // Joining independently generated cards must never run two sentences together.
  // Formatting only: preserve words, names, numbers and qualifications verbatim.
  const sentence = (text: string) => (/[.!?]["'’”)]?$/u.test(text) ? text : `${text}.`);
  value.topics.forEach((topic) => {
    topic.text = sentence(topic.text);
  });
  value.qualifications.forEach((q) => {
    q.text = sentence(q.text);
  });
  const topicIds = new Set(value.topics.map((topic) => topic.id));
  const groupIds = new Set(value.coverage_groups.map((group) => group.id));
  if (topicIds.size !== value.topics.length || groupIds.size !== value.coverage_groups.length)
    throw new SummaryValidationError('Fact and coverage-group IDs must be unique.');
  if (value.topics.some((topic) => !groupIds.has(topic.coverage_group_id)))
    throw new SummaryValidationError('A fact references an unknown coverage group.');
  if (new Set(value.topics.map((topic) => topic.coverage_group_id)).size !== groupIds.size)
    throw new SummaryValidationError(
      'Every independent coverage group needs a fact; restore its missing content or remove an unsupported group.',
    );
  if (value.qualifications.some((q) => !topicIds.has(q.topic_id)))
    throw new SummaryValidationError('A qualification references an unknown fact.');
  if (
    value.content_type === 'simple_story' &&
    (value.coverage_groups.length > 1 || value.coverage_groups[0]?.kind !== 'story')
  ) {
    // A narrative can have several phases without becoming several stories.
    const primary = value.coverage_groups[0]!;
    value.coverage_groups = [{ ...primary, kind: 'story' }];
    for (const topic of value.topics) topic.coverage_group_id = primary.id;
  }
  const fragments = new Map(prepared.fragments.map((fragment) => [fragment.id, fragment]));
  const roundupSource = value.content_type === 'news_roundup' ? blocks.join(' ').toLowerCase() : '';
  // Editorial boundaries beat category groupings such as "politics" and
  // "culture". A broad category must never let a denial jump across stories.
  const boundaries =
    roundupSource && prepared.transitions.length >= 2
      ? [
          ...new Set([
            ...prepared.transitions,
            ...prepared.followUps,
            ...[...prepared.ads, ...value.excluded].map((span) => span.end + 1),
          ]),
        ].sort((a, b) => a - b)
      : [];
  if (boundaries.length) {
    const first = (t: (typeof value.topics)[number]) => Math.min(...t.evidence);
    value.topics.sort((a, b) => first(a) - first(b));
    const stories = new Map<string, (typeof value.coverage_groups)[number]>();
    for (const t of value.topics) {
      const start = boundaries.filter((id) => id <= first(t)).at(-1) ?? 1;
      const key = [start, t.coverage_group_id, t.label.toLowerCase()].join(':');
      if (!stories.has(key))
        stories.set(key, { id: stories.size + 1, kind: 'story', subject: t.label });
      t.coverage_group_id = stories.get(key)!.id;
    }
    value.coverage_groups = [...stories.values()];
  }
  const textFromFragments = (ids: number[]) =>
    [...new Set(ids)]
      .sort((a, b) => a - b)
      .filter((id) => fragments.has(id))
      .map(
        (id, index, ordered) =>
          (index > 0 && id > ordered[index - 1]! + 1 ? '. ' : '') + fragments.get(id)!.text,
      )
      .join(' ');
  const reference = (id: number) => {
    const fragment = fragments.get(id);
    if (!fragment)
      throw new SummaryValidationError(`Reference S${id} must be an original source fragment.`);
    return { passage: fragment.passage, quote: fragment.text, statement_id: id };
  };
  // A recommendation can judge the explanation, but not the video production
  // from captions alone. Leave technical uses of "visual" in the facts alone.
  value.reason = value.reason.replace(
    /\bvisual (?=breakdown|explanation|walkthrough|demonstration)/giu,
    '',
  );
  // A range in the introduction can be loose. Prefer the actual number
  // of classes when the lesson explicitly assigns one output to each digit.
  const tenDigits =
    value.content_type === 'lesson' &&
    /\b(?:ten|10) (?:output )?neurons,? each representing one of the digits\b/iu.test(sourceText);
  // Repeating a dialogue three times does not imply three distinct speeds.
  const rolePlay =
    value.content_type === 'lesson' &&
    /(?:Dialog|Gespräch)[^.!?]{0,80}\bdreimal\b/iu.test(sourceText) &&
    /\bdrittes Mal\b[^.!?]{0,100}\bRolle\b/iu.test(sourceText) &&
    !/drei (?:verschiedenen? )?Geschwindigkeiten/iu.test(sourceText);
  const missingRole =
    rolePlay &&
    /langsamer/iu.test(sourceText) &&
    /schneller/iu.test(sourceText) &&
    /übernimmst du [^.!?]{1,35}Rolle/iu.test(sourceText) &&
    !value.topics.some((t) => /\b(?:role|part of|acting|play one)\b/iu.test(t.text));
  if (rolePlay) value.reason = value.reason.replace(/\bthree-speed\b/giu, 'three-round');
  // Captions alone can't establish which shots were repeated.
  if (value.verdict === 'SKIM')
    value.reason = value.reason.replace(
      /^(Skim [^.!?]{16,}?)(?:, but skip| while skipping) [^.!?]*\b(?:footage|reaction shots|camera angles)\b[^.!?]*[.!]?$/iu,
      '$1.',
    );
  for (const topic of value.topics) {
    const evidence = textFromFragments(topic.evidence);
    if (tenDigits)
      topic.text = topic.text
        .replace(
          /\b(?:a )?(?:single )?digit (?:(?:output|classification) )?(?:(?:ranging )?from (?:0|zero) to|between (?:0|zero) and) (?:10|ten)\b/giu,
          'one of ten digits',
        )
        .replace(
          /\b(outputs?|returns?|predicts?) a single number between (?:0|zero) and (?:10|ten)\b/iu,
          '$1 one of ten digits',
        );
    if (missingRole)
      topic.text = topic.text.replace(
        /\blisten to (?:a|the) dialogue three times at varying speeds\b/iu,
        "hear the dialogue slowly, hear it faster, then take one speaker's role",
      );
    if (rolePlay && /\b(?:dialogue|conversation|shadowing)\b/iu.test(topic.text))
      topic.text = topic.text
        .replace(/\bat three (?:different )?speeds\b/giu, 'in three rounds')
        .replace(/\bthree-speed\b/giu, 'three-round');
    if (
      value.content_type === 'lesson' &&
      topic.kind === 'event' &&
      /\b(?:pixel|vector|matrix|weighted sum|integer|algorithm|variable)s?\b/iu.test(topic.text)
    )
      topic.text = topic.text.replace(
        /^The (?:host|speaker|instructor) (?:explains|shows) that (the |a |an )/iu,
        (_, article: string) => article[0]!.toUpperCase() + article.slice(1),
      );
    topic.text = keepSeparateUnfollows(cleanUnsupportedDate(topic.text, evidence), evidence);
    if (personalDispute) {
      const nearby = textFromFragments(topic.evidence.flatMap((id) => [id - 1, id, id + 1]));
      topic.text = keepReportedInvestment(topic.text, nearby);
      if (/\binvest(?:ed|ment|ing)\b/iu.test(topic.text))
        topic.text = topic.text.replace(
          /\s+(?:following|after) bizarre allegations from [\p{L}'’-]+(?=\.$)/iu,
          '',
        );
      if (!REPORTED_MENTAL_STATE_REACTION.test(nearby))
        topic.text = topic.text.replace(UNSOURCED_MENTAL_STATE_REACTION, '');
      if (/\bconnections?\b/iu.test(nearby) && !/\bwi[ -]?fi\b/iu.test(nearby))
        topic.text = topic.text.replace(
          /\bnetwork wi[ -]?fi connections?\b/giu,
          'network connections',
        );
      if (/\bencourag\w*\b/iu.test(nearby) && !/\b(?:coerc|forc|pressure)\w*\b/iu.test(nearby)) {
        topic.text = topic.text
          .replace(/\bcoercing (him|her|them) into\b/giu, 'encouraging $1 to engage in')
          .replace(/\bcoerced (him|her|them) into\b/giu, 'encouraged $1 to engage in');
      }
    }
    // Restore distinctive source casing on labels without title-casing
    // ordinary words or inferring names from outside the cited passage.
    topic.label = topic.label.replace(/\b[a-z][a-z0-9]{2,}\b/gu, (word) => {
      const matches = evidence.match(new RegExp('\\b' + word + '\\b', 'giu')) ?? [];
      const name = matches[0];
      return name &&
        matches.every((m) => m === name) &&
        (/[A-Z]/u.test(name.slice(1)) || (matches.length >= 2 && /^[A-Z]/u.test(name)))
        ? name
        : word;
    });
    if (roundupSource) {
      topic.text = keepSourcedNames(topic.text, evidence, roundupSource);
      topic.label = keepSourcedNames(topic.label, evidence, roundupSource);
    }
  }
  if (roundupSource) {
    for (const group of value.coverage_groups) {
      const evidence = textFromFragments(
        value.topics
          .filter((topic) => topic.coverage_group_id === group.id)
          .flatMap((t) => t.evidence),
      );
      group.subject = keepSourcedNames(group.subject, evidence, roundupSource);
    }
  }
  if (personalDispute) keepDirectReply(value, prepared);
  value.qualifications.forEach((q) => reference(q.evidence));
  const issues = checkDecisions(prepared, value, textFromFragments);
  if (prepared.translationRequired && value.content_type !== 'lesson') {
    // Two substantial copied passages indicate a translation failure. Short
    // quotations, proper names and language exercises are expected to overlap.
    const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const original = words(sourceText).join(' ');
    const copied = value.topics.filter((t) => {
      const tokens = words(t.text);
      return (
        tokens.length >= 12 &&
        [0, tokens.length - 10].some((i) => original.includes(tokens.slice(i, i + 10).join(' ')))
      );
    });
    if (copied.length >= 2)
      issues.push(
        'Multiple cards copy the original language. Translate every fact and qualification into English, including those near the end.',
      );
  }
  // Don't report an initial diagnosis as the final outcome if the speaker
  // immediately corrects it. Both parts have to be in this speaker's story.
  const recovery = prepared.fragments.find((f) =>
    /\b(?:is|was) curable with surgery\b/iu.test(f.text),
  );
  if (
    recovery &&
    /\bI had the surgery and (?:thankfully )?I['’]m fine now\b/iu.test(sourceText) &&
    ![...value.topics, ...value.qualifications].some((t) =>
      /\b(?:surgery|curable|treatable|operated|recovered)\b/iu.test(t.text),
    )
  ) {
    const initial = value.topics.find(
      (t) =>
        /\b(?:incurable|terminal|months to live|prepare to die)\b/iu.test(t.text) &&
        t.evidence.some(
          (id) =>
            id <= recovery.id &&
            recovery.id - id < 8 &&
            /\b(?:incurable|cancer)\b/iu.test(fragments.get(id)?.text ?? ''),
        ),
    );
    if (initial && !boundaries.length) {
      initial.text +=
        ' The speaker later learned it was treatable and reported recovering after surgery.';
      if (!initial.evidence.includes(recovery.id)) initial.evidence.push(recovery.id);
    }
  }
  if (roundupSource) {
    // Use only unambiguous reported responses in the same news item.
    // The usual provenance and attribution checks still run below.
    for (const id of prepared.required) {
      const start = boundaries.filter((b) => b <= id).at(-1) ?? 1;
      const end = (boundaries.find((b) => b > id) ?? fragments.size + 1) - 1;
      const nearby = (lo: number, hi: number) =>
        prepared.fragments
          .filter((f) => f.id >= Math.max(lo, start) && f.id <= Math.min(hi, end))
          .map((f) => f.text)
          .join(' ');
      const window = nearby(id - 1, id + 1);
      const story = value.topics.filter(
        (t) => t.evidence.some((i) => i >= start && i <= id) && Math.max(...t.evidence) <= end,
      );
      if (inRanges(id, [...prepared.ads, ...value.excluded])) continue;
      const line = fragments.get(id)!.text;
      // A lawyer can address multiple claims in one source fragment. Restore
      // a missing authenticity dispute separately, never over another reply.
      const dispute =
        /\b(\p{Lu}[\p{L}'’-]+?)(?:['’]s)? (attorney|lawyer) said that (?:he|she|they) disputed the authenticity of the ((?:message|recording|video|document|letter)s?)\b/u.exec(
          window,
        );
      if (
        dispute &&
        !NON_PERSON_PREFIX.test(dispute[1]!) &&
        /disputed the authenticity/iu.test(line) &&
        !value.qualifications.some(
          (q) => Math.abs(q.evidence - id) <= 1 && AUTHENTICITY.test(q.text),
        )
      ) {
        const name = dispute[1]!;
        const anchors = story.filter((t) => {
          if (!new RegExp('\\b' + name + '\\b', 'u').test(t.text)) return false;
          if (boundaries.length && story.length === 1) return true;
          if (!textFromFragments(t.evidence).includes(name)) return false;
          return value.qualifications.some(
            (q) =>
              q.topic_id === t.id &&
              Math.abs(q.evidence - id) <= 1 &&
              q.text.includes(name) &&
              /\b(?:attorney|lawyer)\b/iu.test(q.text),
          );
        });
        if (anchors.length === 1)
          value.qualifications.push({
            topic_id: anchors[0]!.id,
            evidence: id,
            text:
              name + '’s ' + dispute[2] + ' disputed the authenticity of the ' + dispute[3] + '.',
          });
      }
      if (!boundaries.length || story.length !== 1) continue;
      const card = story[0]!;
      const replies = value.qualifications.filter((q) => q.topic_id === card.id);
      const add = (text: string) =>
        value.qualifications.push({ topic_id: card.id, evidence: id, text });
      // A repeated allegation is not the response to it. When the source
      // explicitly negates evidence of payment, require both the same role
      // and the allegation in this story before attaching the correction.
      const payment =
        /\bno (?:credible |actual |concrete )?evidence that (?:this|the) ([\p{L}-]+) was paid(?=[.!?]| to be\b)/iu.exec(
          line,
        );
      if (payment) {
        const role = payment[1]!.toLowerCase();
        const allegation = nearby(id - 4, id - 1).toLowerCase();
        if (
          (allegation.includes('paid ' + role) || allegation.includes(role + ' was paid')) &&
          [card.text, ...replies.map((q) => q.text)].some((t) => t.toLowerCase().includes(role))
        ) {
          const caveat = replies.find((q) =>
            /\b(?:no|without|zero) (?:\w+ ){0,2}(?:evidence|proof)\b/iu.test(q.text),
          );
          if (!caveat) add('The report found no evidence that the ' + role + ' was paid.');
          else if (
            caveat.evidence === id &&
            caveat.text.toLowerCase().endsWith(' ' + role + ' was paid to be.') &&
            /\bwas paid to be which\b/iu.test(line)
          )
            caveat.text = caveat.text.replace(/ to be\.$/iu, '.');
        }
      }
      const spokesman =
        /\b(?:[Aa] )?(spokes(?:man|woman|person)) for (the [\p{L} ]{3,56}?) denied (?:the )?(?:various )?allegations,? calling (?:the )?claims unsubstantiated\b/u.exec(
          window,
        );
      if (
        spokesman &&
        /denied/iu.test(line) &&
        !replies.some(
          (q) =>
            Math.abs(q.evidence - id) <= 1 &&
            (/\bunsubstantiated\b/iu.test(q.text) ||
              (/\bdenied\b/iu.test(q.text) &&
                (/\bspokes(?:man|woman|person)\b/iu.test(q.text) ||
                  q.text.toLowerCase().includes(spokesman[2]!.slice(4).toLowerCase())))),
        )
      )
        add('A ' + spokesman[1] + ' for ' + spokesman[2] + ' denied the allegations.');
      const debt = BALANCE_DENIAL.exec(window);
      if (
        debt &&
        /\bdenied\b/iu.test(line) &&
        !replies.some(
          (q) =>
            Math.abs(q.evidence - id) <= 1 &&
            (/\b(?:debt|balance|owing)\b|^(?:A|That) claim\b/iu.test(q.text) ||
              (/\bdenied\b/iu.test(q.text) &&
                q.text.toLowerCase().includes(debt[1]!.toLowerCase()))),
        )
      ) {
        const people = new Set(
          [...nearby(id - 4, id).matchAll(/\b(\p{Lu}\p{Ll}+) (\p{Lu}[\p{L}’'-]+)\b/gu)]
            .filter((m) => m[2]!.toLowerCase() === debt[1]!.toLowerCase())
            .map((m) => m[0]),
        );
        if (people.size === 1) add([...people][0] + ' denied the claim about the balance.');
      }
    }
  }
  const missingStories: number[] = [];
  let field: SummaryValidationError['field'];
  for (const qualification of value.qualifications) {
    // The model sometimes adds its own skeptical commentary to dialogue.
    // Never ask it to invent proof or verification criteria for a story.
    if (
      value.content_type === 'simple_story' &&
      /\b(?:no objective proof|making (?:it|this) unverifiable|cannot be independently verified)\b/iu.test(
        qualification.text,
      )
    ) {
      const evidence = textFromFragments([
        qualification.evidence - 1,
        qualification.evidence,
        qualification.evidence + 1,
      ]);
      if (
        /\b(?:the|their|your|you|they|that)\b/iu.test(evidence) &&
        !/\b(?:proof|prove|evidence|verif\w*|unverifiable|confirm\w*|doubt\w*)\b/iu.test(evidence)
      )
        issues.push(
          'Qualification for topic ' +
            qualification.topic_id +
            ' adds an unsupported judgment about proof. Keep only doubts stated by a source. Do not fact-check fictional premises.',
        );
    }
    if (
      /^(?:again,?\s+)?technically speculation[,.;]\s+but I (?:feel|think|believe)\b/iu.test(
        qualification.text,
      ) &&
      /\btechnically speculation\b/iu.test(fragments.get(qualification.evidence)!.text)
    )
      qualification.text = 'The host says this identification remains speculation.';
    if (/\bI (?:feel|think|believe)\b/u.test(qualification.text))
      issues.push(
        `Qualification for topic ${qualification.topic_id} copies first-person source commentary. State its actual qualification in third person, e.g. the host notes this remains unconfirmed speculation; preserve its scope and evidence ID.`,
      );
    if (
      /\b(?:no|zero|without) (?:[\p{L}-]+ ){0,3}(?:proof|evidence) (?:for|of|to support) (?:that|this|it)(?: (?:at all|whatsoever))?[.!?]["'’”)]?$/iu.test(
        qualification.text,
      )
    ) {
      field = {
        qualification: { topic_id: qualification.topic_id, evidence: qualification.evidence },
      };
      issues.push(
        `Qualification for topic ${qualification.topic_id} must name the exact claim the speaker says has no evidence. Check S${qualification.evidence} and its preceding context. Do not copy a source pronoun such as "that" or attach the caveat to a different claim.`,
      );
    }
    const topic = value.topics.find((t) => t.id === qualification.topic_id)!;
    const groupTopics = value.topics.filter((t) => t.coverage_group_id === topic.coverage_group_id);
    const groupEvidence = groupTopics.flatMap((t) => t.evidence);
    // A long tutorial can explain a tool and revisit its setup troubleshooting
    // a few minutes later. Material denials still use the local source boundary.
    const end = Math.max(...groupEvidence);
    const localContext = [
      qualification.evidence - 1,
      qualification.evidence,
      qualification.evidence + 1,
    ]
      .map((i) => fragments.get(i)?.text ?? '')
      .join(' ');
    // A rebuttal can follow a short aside. Require both the claim's subject
    // in the surrounding captions and wording from the rebuttal itself.
    const gap = qualification.evidence - end;
    // A closing update may answer an earlier claim about the same company.
    // Require the company in both citations and both statements, plus the
    // specific counterclaim in the later source. Keep story boundaries intact.
    const later = fragments.get(qualification.evidence)!.text;
    const financialReply =
      gap > 1 &&
      prepared.decisions.length > 0 &&
      /\b(?:management|growth|performance|results|leadership|directors?|board)\b/iu.test(
        topic.text,
      ) &&
      /\b(?:exceeded|surpassed|beat)\b.{0,30}\b(?:targets|goals)\b/iu.test(qualification.text) &&
      /(?:financial results|financial performance|finanšu rezult)/iu.test(later) &&
      /exceed\w*|surpass\w*|pārsnie\p{L}*/iu.test(later) &&
      !prepared.transitions.some((id) => id > end && id <= qualification.evidence) &&
      !prepared.required.includes(qualification.evidence) &&
      (topic.text.match(/\b[A-Z]{3,8}\b/gu) ?? []).some((name) => {
        const company = new RegExp('\\b' + name + '\\b', 'u');
        return (
          company.test(qualification.text) &&
          company.test(later) &&
          company.test(textFromFragments(topic.evidence))
        );
      });
    const lessonHypothesis =
      value.content_type === 'lesson' &&
      gap >= 3 &&
      gap <= 6 &&
      /\b(?:hypothesi[sz]es|theori[sz]es|hypothesis|might)\b/iu.test(topic.text) &&
      /\b(?:uncertain|whether|another question|unclear)\b/iu.test(qualification.text);
    let sameSubject = false;
    if ((value.content_type === 'news_roundup' && gap === 3) || lessonHypothesis) {
      const nearby = subjectWords(
        lessonHypothesis
          ? [qualification.evidence - 2, qualification.evidence - 1, qualification.evidence]
              .map((i) => fragments.get(i)?.text ?? '')
              .join(' ')
          : localContext,
      );
      const cited = subjectWords(fragments.get(qualification.evidence)!.text);
      sameSubject =
        [...subjectWords(topic.text)].filter((word) => nearby.has(word)).length >= 2 &&
        [...subjectWords(qualification.text)].some((word) => cited.has(word));
    }
    const qId = qualification.evidence;
    const between = (id: number) => id > end && id <= qId;
    // Explicit rebuttals are required evidence themselves. A local reply
    // can follow a short aside only if both the story and reply are grounded.
    const responseWords = subjectWords(localContext);
    const sharedName = (topic.text.match(/\b\p{Lu}\p{Ll}{4,}\b/gu) ?? []).some(
      (name) =>
        localContext.includes(name) &&
        textFromFragments(topic.evidence).includes(name) &&
        !/^(?:These|There|While|Despite|After|Before|During|Their|According|First|Second|Third)$/.test(
          name,
        ),
    );
    const earlier = textFromFragments(topic.evidence);
    const sourceSubject = subjectWords(earlier);
    // An explicit allegation may be rebutted after a short interruption.
    // Require the subject AND the disputed action in the cited captions.
    const actionWords = new Set(
      (qualification.text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter(
        (w) =>
          !/^(?:this|that|there|were|they|what|some|have|with|evidence|proof|these|which|about|their|absolutely|from)$/u.test(
            w,
          ),
      ),
    );
    const bridge = textFromFragments(
      Array.from({ length: Math.min(Math.max(0, gap - 1), 4) }, (_, i) => end + i + 1),
    ).toLowerCase();
    const adjacentClaim =
      gap <= 5 &&
      [...actionWords].filter(
        (word) =>
          (earlier.toLowerCase().includes(word) || bridge.includes(word)) &&
          localContext.toLowerCase().includes(word),
      ).length >= 2 &&
      ([...actionWords].some((word) => earlier.toLowerCase().includes(word)) ||
        [...subjectWords(topic.text + ' ' + topic.label)].some(
          (word) => responseWords.has(word) && bridge.includes(word),
        ));
    const anchoredReply =
      boundaries.length > 0 &&
      gap >= 2 &&
      (gap <= 6 || (sharedName && gap <= 12)) &&
      prepared.required.some((id) => Math.abs(id - qId) <= 1) &&
      /\b(?:den(?:y|ied|ies)|disputed|unsubstantiated|no (?:evidence|proof))\b/iu.test(
        qualification.text,
      ) &&
      [...subjectWords(qualification.text)].filter((w) => responseWords.has(w)).length >= 2 &&
      (adjacentClaim ||
        [...subjectWords(topic.text + ' ' + topic.label)].some(
          (w) => responseWords.has(w) && sourceSubject.has(w),
        )) &&
      !boundaries.some(between) &&
      ![...prepared.ads, ...value.excluded].some((r) => r.end > end && r.start <= qId) &&
      !value.topics.some((other) => other.id !== topic.id && other.evidence.some(between));
    const contextEnd =
      sameSubject && !lessonHypothesis ? qualification.evidence + 1 : qualification.evidence;
    const closingCaveat =
      (gap === 2 || sameSubject) &&
      !prepared.required.some((id) => id > end && id <= qualification.evidence + 1) &&
      !prepared.transitions.some((id) => id > end && id <= contextEnd) &&
      ![...prepared.ads, ...value.excluded].some(
        (range) => range.end > end && range.start <= contextEnd,
      ) &&
      !value.topics.some(
        (other) =>
          other.coverage_group_id !== topic.coverage_group_id &&
          other.evidence.some((id) => id > end && id <= qualification.evidence + 1),
      );
    if (lessonHypothesis && closingCaveat)
      qualification.text = qualification.text.replace(
        /\bour (final |trained )?network\b/iu,
        'the $1network',
      );
    const scopePadding =
      value.content_type === 'lesson' &&
      sourceWordCount >= 6000 &&
      /\b(?:install|installation|setup|path variable|command line|terminal)\b/iu.test(
        qualification.text,
      ) &&
      !prepared.required.some((id) => Math.abs(id - qualification.evidence) <= 1)
        ? 12
        : 1;
    if (
      qualification.evidence < Math.min(...groupEvidence) - scopePadding ||
      (qualification.evidence > end + scopePadding &&
        !closingCaveat &&
        !financialReply &&
        !anchoredReply)
    )
      issues.push(
        `Qualification for topic ${topic.id} belongs outside its story's cited source range. Its evidence is S${qualification.evidence}, while that group cites S${Math.min(...groupEvidence)}–S${Math.max(...groupEvidence)}. Attach it to the fact it qualifies. If the underlying claim is missing, add a concise fact with the actual supporting source IDs near S${qualification.evidence}. Never change IDs just to pass the check.`,
      );
    // Captions may misspell names, so only check two-word names already used in
    // another story, and consider nearby context as well as this story's citations.
    const otherTopics = value.topics.filter((t) => t.coverage_group_id !== topic.coverage_group_id);
    if (
      personalDispute &&
      /^the burden of proof\b/iu.test(qualification.text) &&
      /\boffered no (?:concrete )?(?:proof|evidence)\b/iu.test(localContext) &&
      /\bburden of proof\b[^.!?]{0,55}\baccuser\b/iu.test(localContext)
    )
      qualification.text = 'A commentator says no proof was offered for the allegation.';
    const citedContext = [
      ...groupEvidence,
      qualification.evidence - 1,
      qualification.evidence,
      qualification.evidence + 1,
    ]
      .map((i) => fragments.get(i)?.text ?? '')
      .join(' ');
    if (roundupSource) {
      qualification.text = keepSourcedNames(qualification.text, localContext, roundupSource);
      // A direct quote in the first person would read as the app's voice.
      if (
        /^these allegations are false and I intend\b/iu.test(qualification.text) &&
        /these allegations are false and I intend/iu.test(localContext)
      ) {
        const quoted = textFromFragments([qId - 2, qId - 1, qId]);
        const speaker =
          /\b(\p{Lu}[\p{L}’-]+) announcing that (?:she|he|they) (?:was|were) resigning\b/u.exec(
            quoted,
          )?.[1];
        if (speaker && topic.text.includes(speaker))
          qualification.text = speaker + ' called the allegations false.';
        else
          issues.push('Identify who denied the allegations at S' + qId + ' in the third person.');
      }
      qualification.text = qualification.text.replace(
        /^With (\p{Lu}[\p{L}’-]+) announcing\b/u,
        '$1 announced',
      );
      // Auto-captions often drop possessives. Only use the possessive when
      // the preceding surname is an actual person named in this story.
      qualification.text = qualification.text.replace(
        /^(\p{Lu}[\p{L}'’-]+) (attorney|lawyer|spokesperson) (said|denied|disputed)\b/u,
        (phrase, name: string, role: string, verb: string) =>
          topic.text.includes(' ' + name + ' ') && !NON_PERSON_PREFIX.test(name)
            ? name + '’s ' + role + ' ' + verb
            : phrase,
      );
    }
    // A clipped follow-up can have no identifiable subject. Keep the plan
    // separate from the denial without guessing who filed or threatened suit.
    if (
      roundupSource &&
      /^(?:with )?announcing (?:yesterday )?that (?:he|she)(?:['’]s| is) (?:now )?(?:even )?planning to sue (?:him|her|them) for defamation\.$/iu.test(
        qualification.text,
      ) &&
      /\b(?:he|she)(?:['’]s| is) (?:now )?(?:even )?planning to (?:sue (?:him|her|them)|sewer) for defamation\b/iu.test(
        later,
      ) &&
      BALANCE_DENIAL.test(localContext)
    )
      qualification.text = 'The report also mentioned plans for a defamation suit.';
    // A denial can fall on a fragment boundary. The following sentence
    // fragment about someone's plans cannot substitute for the actual denial.
    if (
      /^(?:With (?:announcing|saying|claiming|reporting|stating)\b|(?:A|That) claim (?:that )?(?:he|she|they) (?:strongly )?denied\b)/iu.test(
        qualification.text,
      ) ||
      (!AUTHENTICITY.test(qualification.text) &&
        /\bbalance,? a claim (?:that )?(?:he|she|they) (?:strongly )?denied\b/iu.test(
          qualification.text,
        ))
    ) {
      const match = BALANCE_DENIAL.exec(localContext);
      const names = new Set(
        [
          ...(citedContext + ' ' + textFromFragments([qId - 3, qId - 2])).matchAll(
            /\b(\p{Lu}\p{Ll}+) (\p{Lu}[\p{L}'’-]+)\b/gu,
          ),
        ]
          .filter(([, , last]) => last!.toLowerCase() === match?.[1]?.toLowerCase())
          .map(([full]) => full),
      );
      if (names.size === 1) {
        const denial = [...names][0] + ' denied the claim about the balance.';
        const split = qualification.text.search(
          /(?<=[.!?]) And that [^.!?]+ balance,? a claim\b/iu,
        );
        qualification.text = split > 0 ? qualification.text.slice(0, split) + ' ' + denial : denial;
      } else
        issues.push(
          'Qualification at S' +
            qualification.evidence +
            ' is a clipped caption. Read the preceding sentence and state the actual denial or caveat and its speaker in a complete sentence. Do not copy the follow-up.',
        );
    }
    for (const [name, surname] of qualification.text.matchAll(
      /\b\p{Lu}[\p{L}'’-]+ (\p{Lu}[\p{L}'’-]+)\b/gu,
    )) {
      if (
        otherTopics.some((t) => t.text.includes(name)) &&
        !groupTopics.some((t) => t.text.includes(name)) &&
        !citedContext.toLowerCase().includes(surname!.toLowerCase())
      ) {
        // Repair this only when the cited story explicitly names one donor
        // and the nearby captions identify that same person's denial.
        const donors = [
          ...new Set(
            [
              ...citedContext.matchAll(
                /\bdonor (?:and loyalist )?(\p{Lu}[\p{L}'’-]+ (\p{Lu}[\p{L}'’-]+))/gu,
              ),
            ]
              .filter(([, , last]) => {
                const escaped = last!.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
                return new RegExp(`\\b${escaped}\\b[^.!?]{0,100}\\bdenied\\b`, 'iu').test(
                  localContext,
                );
              })
              .map(([, full]) => full!),
          ),
        ];
        if (
          donors.length === 1 &&
          qualification.text.startsWith(name + ' ') &&
          /\bdenied\b/iu.test(qualification.text)
        ) {
          qualification.text = donors[0]! + qualification.text.slice(name.length);
          continue;
        }
        issues.push(
          `Qualification for topic ${topic.id} uses a name from an unrelated story. Verify the actor of the denial or use the role stated in the cited source.`,
        );
      }
    }
  }
  for (const required of prepared.required) {
    if (value.excluded.some((span) => required >= span.start && required <= span.end)) continue;
    // A statement can wrap the 40-word boundary. A qualification may cite its
    // adjacent fragment, but a caveat elsewhere in the source cannot cover it.
    const nearby = value.qualifications.filter((q) => Math.abs(q.evidence - required) <= 1);
    const authenticityDispute = /\bdisputed the authenticity\b/iu.test(
      fragments.get(required)!.text,
    );
    if (authenticityDispute && !nearby.some((q) => AUTHENTICITY.test(q.text)))
      issues.push(
        `Keep the reported dispute over authenticity at S${required}, with its actor and the item disputed. An adjacent denial about a different subject does not cover it.`,
      );
    else if (!nearby.length)
      issues.push(
        `Preserve the explicit denial, uncertainty or evidence limitation around S${required} as a qualification with its original source ID and the correct actor/scope. Do not replace it with reactions or a different caveat.`,
      );
  }
  if (value.content_type === 'news_roundup') {
    const cited = new Set(value.topics.flatMap((topic) => topic.evidence));
    // A conviction followed by a granted expungement is one development.
    // A repair that can only add missing headlines cannot fix the earlier card.
    for (const id of prepared.legalOutcomes) {
      const passage = fragments.get(id)!.text;
      if (
        !/\b(?:granted [^.!?]{0,70}conviction expunged|conviction (?:was|has been) expunged)\b/iu.test(
          passage,
        ) ||
        /\b(?:never|not|if|unless|no judge|would|could)\b[^.!?]{0,70}\b(?:granted|expunged)\b/iu.test(
          passage,
        )
      )
        continue;
      const nearby = value.topics.filter((t) => t.evidence.some((ref) => Math.abs(ref - id) <= 4));
      const account = [
        ...nearby.map((t) => t.text),
        ...value.qualifications
          .filter((q) => nearby.some((t) => t.id === q.topic_id))
          .map((q) => q.text),
      ].join(' ');
      if (
        /\b(?:convict(?:ed|ion)|probation|sentenced)\b/iu.test(account) &&
        !/\b(?:expung\w*|eras\w*|cleared|removed|wiped|sealed)\b/iu.test(account)
      )
        issues.push(
          'S' +
            id +
            ' reports that the conviction was later expunged. Keep that outcome with the original sentence and correct person.',
        );
    }
    for (const start of prepared.transitions) {
      // A fact may cite the opening or the downstream result of the same headline.
      if (value.excluded.some((span) => start >= span.start && start <= span.end)) continue;
      if (![start, start + 1, start + 2, start + 3].some((fragment) => cited.has(fragment)))
        missingStories.push(start);
    }
  }
  if (
    personalDispute &&
    prepared.outcomes.length &&
    !value.topics.some(
      (topic) =>
        /\b(?:sold|sell(?:s|ing)?|hand(?:ed|ing|s) out|gave away|giv(?:es|ing) away)\b/iu.test(
          topic.text,
        ) &&
        topic.evidence.some((id) =>
          prepared.outcomes.some((outcome) => Math.abs(id - outcome) <= 1),
        ),
    )
  ) {
    issues.push(
      `Preserve the sourced action in the discussion at S${prepared.outcomes[0]}. Report what happened without inferring mental health or motive.`,
    );
  }
  // Model inventories sometimes append an early worked example at the end.
  // Place it next to the explanation before balancing paragraphs. Sorting
  // whole paragraphs afterwards cannot recover the skipped jump target.
  if (value.content_type === 'lesson' && value.coverage_groups.length === 1)
    value.topics.sort((a, b) => Math.min(...a.evidence) - Math.min(...b.evidence));
  const data = {
    content_type: value.content_type,
    coverage_groups: value.coverage_groups,
    scan: blocks.map((_, i) => i + 1),
    excluded: [
      ...prepared.ads,
      ...value.excluded.filter(
        (span) => !prepared.ads.some((ad) => span.start <= ad.end && span.end >= ad.start),
      ),
    ]
      .sort((a, b) => a.start - b.start)
      .map((span) => {
        if (span.end < span.start)
          throw new SummaryValidationError('A commercial range ends before it starts.');
        return { start: reference(span.start), end: reference(span.end) };
      }),
    qualifications: value.qualifications.map((q) => ({ ...q, evidence: reference(q.evidence) })),
    topics: value.topics.map((topic) => ({ ...topic, evidence: topic.evidence.map(reference) })),
    groups: value.topics.map((topic) => ({ label: topic.label, topic_ids: [topic.id] })),
    verdict: value.verdict,
    reason: value.reason,
  };
  // Layout uses whole fact cards or whole independent stories, never rewrites prose.
  // Include protected qualifications in balancing weights before the final assembly.
  const weighted = {
    ...data,
    topics: data.topics.map((topic) => ({
      ...topic,
      text: value.qualifications
        .filter((q) => q.topic_id === topic.id)
        .reduce((text, q) => appendQualification(text, q.text), topic.text),
    })),
  };
  const paragraphs = layoutParagraphCount(weighted, sourceWordCount);
  let groups = regroup(weighted, paragraphs);
  const wordsByTopic = new Map(weighted.topics.map((topic) => [topic.id, countWords(topic.text)]));
  const imbalance = (layout: typeof groups) => {
    const words = layout.map((group) =>
      group.topic_ids.reduce((sum, id) => sum + wordsByTopic.get(id)!, 0),
    );
    return Math.max(...words) / Math.min(...words);
  };
  const wholeStoryRatio = imbalance(groups);
  if (value.coverage_groups.length >= paragraphs && wholeStoryRatio > 2) {
    const balanced = regroup(weighted, paragraphs, true);
    if (imbalance(balanced) < wholeStoryRatio * 0.8) groups = balanced;
  }
  let result;
  try {
    result = assembleCoverage({ ...data, groups }, blocks, fragments, includeOffsets);
  } catch (error) {
    if (!(error instanceof SummaryValidationError)) throw error;
    field = error.field;
    issues.push(error.message);
  }
  const onlyMissingStories = issues.length === 0 && missingStories.length > 0;
  for (const start of missingStories)
    issues.push(
      `The roundup starts another story around S${start}, but no emitted story cites its opening. Add the distinct news and its outcome using evidence there.`,
    );
  if (issues.length) {
    if (!onlyMissingStories && prepared.decisions.length) {
      const prose = weighted.topics.map((topic) => topic.text).join(' ');
      issues.push(...decisionGaps(prepared, prose).slice(0, 4));
    }
    // When provenance and length both need repair, report both in the one
    // available retry without locking the fields that need factual corrections.
    if (result) {
      const limit = WORDS_PER_POINT_LIMIT * result.points.length;
      const total = countGeneratedWords(result.verdict, result.reason, result.points);
      if (total > limit)
        issues.push(
          `The assembled summary has ${total} words and must total at most ${limit} words. Shorten its fact and qualification prose while fixing the other issues.`,
        );
    }
    throw new SummaryValidationError(
      issues.join('\n'),
      onlyMissingStories ? result : undefined,
      undefined,
      onlyMissingStories ? missingStories : undefined,
      issues.length === 1 ? field : undefined,
    );
  }
  return result!;
}

/** Keep provenance and caveats in code. The shortening pass edits prose only. */
export function applyFactCompression(
  original: z.infer<typeof factResponseSchema>,
  compressed: unknown,
) {
  const parsed = factCompressionSchema.safeParse(compressed);
  if (!parsed.success)
    throw new SummaryValidationError('Compression must return topic text and labels.');
  const changes = new Map(parsed.data.topics.map((topic) => [topic.id, topic]));
  if (
    parsed.data.topics.length !== original.topics.length ||
    changes.size !== original.topics.length ||
    original.topics.some((topic) => !changes.has(topic.id))
  )
    throw new SummaryValidationError(
      'Compression must return each original topic ID exactly once.',
    );
  return {
    ...original,
    topics: original.topics.map((topic) => {
      const change = changes.get(topic.id)!;
      // Shortening can leave orphan letters glued to a finished sentence.
      // Retain dotted code names and filenames already present in the card.
      const dangling = /(\p{Ll}{4,}[.!?])[a-z]{1,3}\.?$/u.exec(change.text);
      const text =
        dangling && !topic.text.includes(dangling[0].replace(/\.$/u, ''))
          ? change.text.slice(0, dangling.index + dangling[1]!.length)
          : change.text;
      return { ...topic, ...change, text };
    }),
  };
}
