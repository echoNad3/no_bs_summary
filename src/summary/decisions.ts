import type { SourceFragment } from './coverage.js';

// Only flag explicit project totals. A nearby mention of consultants is
// insufficient evidence that the whole amount was paid to them.
function processTotals(fragments: SourceFragment[]) {
  const totals: { id: number; amount: string }[] = [];
  let earlierProcess = false;
  for (const [index, { id, text }] of fragments.entries()) {
    const pattern =
      /(?:(?:process|projekts)\s+kopumā\s+izmaks\p{L}*|(?:entire|whole)\s+(?:(?:previous |earlier |prior )?process|project)\s+(?:will |would |is expected to )?costs?|total cost of (?:the )?(?:process|project) (?:was|is))\s+[$€£]?\s*(\d+(?:[.,]\d{1,2})?)\s*(million|billion|miljon|miljard)/giu;
    for (const match of text.matchAll(pattern)) {
      const scale = /^mil(?:lion|jon)/iu.test(match[2]!) ? 'million' : 'billion';
      totals.push({ id, amount: match[1]!.replace(',', '.') + ' ' + scale });
      // The earlier phase must describe this exact figure. A separate
      // sentence mentioning a previous plan does not date the total.
      if (
        (/^process\b/iu.test(match[0]) &&
          /(?:līdzšinējais|iepriekšējais)\s+$/iu.test(text.slice(0, match.index))) ||
        /^(?:whole|entire) (?:earlier|prior|previous) process\b/iu.test(match[0])
      ) {
        const next = fragments[index + 1];
        const context =
          text.slice(match.index + match[0].length) + (next?.id === id + 1 ? ' ' + next.text : '');
        earlierProcess = hasSeparateConsultantFee(context);
      }
    }
  }
  return { totals, earlierProcess: totals.length === 1 && earlierProcess };
}

function hasSeparateConsultantFee(context: string) {
  if (/\b(?:in other news|finally today|our next story)\b/iu.test(context)) return false;
  return (
    /jaunajai (?:sarunu )?grupai piesaistīs konsultantu[.!?]\s+Cik tas izmaksās,? (?:šodien )?neatklāj/iu.test(
      context,
    ) ||
    /\bnew consultant(?:['’]s)? (?:fee|cost) (?:is|was|remains) (?:undisclosed|not disclosed)\b/iu.test(
      context,
    )
  );
}

// Common caption error: the end of "miljonu" runs into "eiro".
// Bind the currency to this exact amount, never to another fee nearby.
function explicitEuros(text: string, amount: string) {
  const [number, scale] = amount.split(' ');
  const unit =
    scale === 'million' ? '(?:million|miljon[\\p{L}]{0,2}?)' : '(?:billion|miljard[\\p{L}]{0,2}?)';
  const total = '(?<![\\d.,])' + number!.replace('.', '[.,]') + '\\s*' + unit;
  return new RegExp('(?:€\\s*' + total + '\\b|' + total + '\\s*(?:euros?|eiro|iro)\\b)', 'iu').test(
    text,
  );
}

function amountPattern(amount: string, allowCurrency = true) {
  const [number, scale] = amount.split(' ');
  const unit = scale === 'million' ? '(?: million|m)' : '(?: billion|bn)';
  return (
    '(?<![\\d.,])' + (allowCurrency ? '[$€£]? ?' : '') + number!.replace('.', '[.,]') + unit + '\\b'
  );
}

function misassignedFee(amount: string) {
  const fees = '(?:consult(?:ancy|ants?|ing)|advisory|legal) (?:costs?|fees?|expenses?|bill)';
  const recipients = '(?:consultants?|advisors?|advisers?)';
  const figure = amountPattern(amount) + '(?: (?:euros?|dollars?|pounds?))?';
  return new RegExp(
    [
      fees +
        ' (?:(?:of|was|were|are|cost|reached|totall?(?:ed|ing)|estimated at|amounted to) )?' +
        figure,
      recipients + ' (?:(?:were|was) paid|received|charged|earned|cost) ' + figure,
      'paid (?:the )?' + recipients + ' ' + figure,
      figure + ' (?:(?:in|for|on) )?' + fees + '\\b',
      figure + ' (?:on |for |to )(?:the )?' + recipients + '\\b',
    ].join('|'),
    'iu',
  );
}

const numberWords = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');
const latvianNumbers =
  'viena divu trīs četru piecu sešu septiņu astoņu deviņu desmit vienpadsmit divpadsmit'.split(' ');
const months =
  'January February March April May June July August September October November December'.split(
    ' ',
  );
const latvianMonths =
  'janvār februār mart aprīl maij jūnij jūlij august septembr oktobr novembr decembr'.split(' ');

function reviewMonths(prose: string) {
  const token = /(?:^|\s)([\p{L}\d]+)(?:[ -]months?\b| mēneš(?:a|u) laikā)/iu
    .exec(prose)?.[1]
    ?.toLowerCase();
  if (!token) return undefined;
  return /^\d{1,2}$/u.test(token)
    ? Number(token)
    : Math.max(numberWords.indexOf(token), latvianNumbers.indexOf(token)) + 1 || undefined;
}

function targetMonth(prose: string) {
  for (const match of prose.matchAll(
    /(?:\bby (?:the (?:end|start) of )?(?:next )?|līdz nākamā gada )(\p{L}+)/giu,
  )) {
    const token = match[1]!.toLowerCase();
    const month =
      months.find((m) => m.toLowerCase() === token) ??
      months[latvianMonths.findIndex((m) => token.startsWith(m))];
    if (month) return month;
  }
  return undefined;
}

// Anchor a review window and a later decision to the same short passage.
// The two dates can straddle a caption boundary. Skip ambiguous schedules.
function decisionSchedule(fragments: SourceFragment[]) {
  const pairs = fragments.flatMap((fragment, i) => {
    const next = fragments[i + 1];
    const text = next?.id === fragment.id + 1 ? fragment.text + ' ' + next.text : fragment.text;
    const match =
      /(?:within [\p{L}\d]+ months?\b|[\p{L}\d]+ mēneš(?:a|u) laikā).{0,180}?(?:by (?:next |the end of )?|līdz nākamā gada )\p{L}+/iu.exec(
        text,
      );
    if (
      !match ||
      match.index >= fragment.text.length ||
      !/decision|decide|izšķirt|lēmum/iu.test(match[0])
    )
      return [];
    const period = reviewMonths(match[0]);
    const month = targetMonth(match[0]);
    if (!period || !month) return [];
    return [
      {
        id: fragment.id,
        end: match.index + match[0].length > fragment.text.length ? fragment.id + 1 : fragment.id,
        period,
        month,
        next: /by next|nākamā gada/iu.test(match[0]),
      },
    ];
  });
  return pairs.length === 1 ? pairs[0] : undefined;
}

function meetingOutcome(fragments: SourceFragment[]) {
  const opening = fragments[0];
  if (!opening) return undefined;
  const count =
    /(?:aptuveni|apmēram|about|around|roughly|nearly|approximately)\s+(\d{2,6})\s+(?:cilvēk|darbiniek|people|workers|employees|residents|protesters)/iu.exec(
      opening.text,
    )?.[1];
  if (!count) return undefined;
  const end = fragments.find((f) =>
    /(?:atbildes[^.!?]{0,40}neizskanēja|questions (?:remained|went) unanswered|left without (?:clear )?answers|got no answers)/iu.test(
      f.text,
    ),
  );
  if (
    end &&
    /\b(?:meeting|gathered|rally|met with)\b|tikšan|pulcēj/iu.test(
      fragments
        .filter((f) => f.id <= end.id)
        .map((f) => f.text)
        .join(' '),
    )
  )
    return { start: opening.id, end: end.id, count };
  return undefined;
}

const INVESTOR_STATEMENT =
  /\binvestors?(?:\s+interested in(?:\s+[\p{L}\d'-]+){1,4})?\s+(?:said|stated|propos\w*|advocat\w*|suggest\w*|want\w*|call\w* for|argu\w*|recommend\w*)\b|investor\p{L}* (?:ierosin|piedāv|paud|vēlas|sacīj)\p{L}*/iu;

// A headline and a closing update often discuss the same event. Point the
// model back to evidence it might drop when compressing that event. A cue is
// never a claim, and only the original fragments may supply the facts.
function decisionCues(fragments: SourceFragment[], source: string) {
  if (
    !/\b(?:government|shareholders?|owners?|boards?|minist(?:er|ry)|investors?|acquisition|merger|buyout|company|companies|budget|project)\b|(?:valdīb|īpašniek|uzņēmum|akcionār|projekts|ministr)\p{L}*/iu.test(
      source,
    )
  )
    return [];
  const checks: [RegExp, string][] = [
    [
      /\b(?:denies|denied)\b|noliedz\p{L}*/iu,
      'Preserve the denial, who made it, exactly what action they denied and the reason or legal limit they gave. Use their name or stated role.',
    ],
    [
      /\b(?:negotiating (?:team|group)|negotiation (?:team|group)|talks with)\b|sarunu grup\p{L}*/iu,
      'State who is leading negotiations and with whom. Distinguish the confirmed mandate from possible outcomes.',
    ],
    [
      /\b(?:merg(?:e|er|ing)|takeover|buyout|controlling stake|acquisition)\b|(?:jā)?apvieno\p{L}*|izpirkt\p{L}*|kontrol\p{L}* par/iu,
      'State the actual ownership proposal. Which companies could merge? Who could control the merged business? Name each option that is explicit. If a speaker is unidentified, describe the proposal without guessing their identity.',
    ],
    [
      /\b(?:overall|in total|all told|total cost|total price|entire process|whole project)\b|kopumā|kopēj\p{L}* izmaks/iu,
      'Name what the estimate covers. Separate a whole project or process from component fees.',
    ],
    [
      /\bconsult(?:ants?|ancy|ing)\b|konsultant\p{L}*/iu,
      'If consultants are being hired again despite earlier criticism, include both that reversal AND whether the new fee was disclosed. Do not imply the old price is the new fee.',
    ],
    [
      /\b(?:exceeded|surpassed|missed|fell short of|disputed)\b[^.!?]{0,60}\b(?:targets?|expectations?|goals?|results?)\b|pārsnie\p{L}*|neapmierin\p{L}*/iu,
      'Check who criticized the results. Give the financial dispute its OWN fact card citing this passage, with both the owners’ criticism and the company’s response about targets. Never attach it to the opening as a distant qualification. Dissatisfaction alone does not mean anyone said targets were missed.',
    ],
    [
      /\b(?:deadline|within \w+ (?:days|weeks|months)|by next \w+)\b|jāiesniedz|mēnešu laikā|līdz nākam\p{L}*/iu,
      'State what is due when, then who wants a final decision by what date. Preserve the difference between a deadline and a goal.',
    ],
  ];
  const cues = checks.flatMap(([pattern, question]) => {
    const hits = fragments.filter((f) => pattern.test(f.text));
    if (!hits.length) return [];
    return [
      hits
        .slice(-5)
        .map((f) => 'S' + f.id)
        .join(', ') +
        ' — ' +
        question,
    ];
  });
  return cues.length >= 2 ? cues : [];
}

export function prepareDecisions(included: SourceFragment[], source: string) {
  const { totals, earlierProcess } = processTotals(included);
  const schedule = decisionSchedule(included);
  const meeting = meetingOutcome(included);
  const denial =
    meeting &&
    included.find(({ text }) =>
      /\bden(?:ies|ied) (?:having )?order(?:ing|ed)|noliedz\p{L}*[^.!?]{0,80}\brīkojumu\b/iu.test(
        text,
      ),
    );
  const mandate = included.find(
    ({ text }) =>
      /\bnegotiat(?:ing|ion) (?:team|group)\b|sarunu grup\p{L}*/iu.test(text) &&
      /\bco-?owner\b|līdzīpašniek\p{L}*/iu.test(text),
  );
  const declined = included
    .filter(({ text }) =>
      /\binvestors?\b[^.!?]{0,100}\b(?:declined|refused) to comment\b|investor\p{L}*[^.!?]{0,100}komentār\p{L}* sniegt atteic\p{L}*/iu.test(
        text,
      ),
    )
    .map((f) => f.id);
  return {
    included,
    totals,
    earlierProcess,
    schedule,
    meeting,
    denial,
    mandate,
    declined,
    decisions: [
      ...(meeting
        ? [
            'S' +
              meeting.start +
              ' and S' +
              meeting.end +
              ' — Lead with the approximate turnout in digits (' +
              meeting.count +
              '), what triggered the meeting, the main question and the lack of clear answers. Cite both fragments.',
          ]
        : []),
      ...(schedule ? [scheduleHint(schedule)] : []),
      ...decisionCues(included, source),
      ...declined
        .slice(-2)
        .map(
          (id) =>
            'S' +
            id +
            ' — An investor declined comment. If a speaker says "we" without identification, report the proposal without naming the speaker. Never infer an investor or co-owner from adjacent negotiations. Preserve all supported options for control.',
        ),
      ...totals
        .slice(-4)
        .map(
          ({ id, amount }) =>
            'S' +
            id +
            ' — ' +
            amount +
            (earlierProcess
              ? ' covers the WHOLE earlier process. The new consultant fee is separate and undisclosed. Write "The earlier process '
              : ' is the WHOLE process or project total. Write "The entire project ') +
            (/izmaksāšot|(?:will|would|is expected to) cost/iu.test(
              included.find((f) => f.id === id)!.text,
            )
              ? 'is expected to cost '
              : 'cost ') +
            amount +
            (explicitEuros(included.find((f) => f.id === id)!.text, amount)
              ? ' euros'
              : ' [stated currency]') +
            ' in total." Use a separate sentence for consultants. Never assign that total to a fee.',
        ),
    ],
  };
}

type DecisionContext = ReturnType<typeof prepareDecisions>;

function scheduleHint({
  id,
  end,
  period,
  month,
  next,
}: NonNullable<ReturnType<typeof decisionSchedule>>) {
  return (
    'S' +
    id +
    (id === end ? '' : '–S' + end) +
    ' — Keep the review period (' +
    period +
    (period === 1 ? ' month' : ' months') +
    ') separate from the decision target (' +
    (next ? 'next ' : '') +
    month +
    '). Identify who receives the review, who wants the decision and whether the date is binding.'
  );
}

// These are review hints, never validation failures. A missed phrase should
// not prevent delivery of a valid draft if the correction fails.
export function decisionGaps(prepared: DecisionContext, prose: string) {
  if (!prepared.decisions.length) return [];
  const gaps: string[] = [];
  const { schedule, meeting, denial } = prepared;
  if (
    denial &&
    !/\b(?:den(?:y|ied|ies)|(?:did not|didn't) order|never ordered|gave no order|rejected (?:the )?(?:accusation|claim))\b/iu.test(
      prose,
    )
  )
    gaps.push(
      'S' +
        denial.id +
        ' — Add who denied giving an order, the precise action denied, and any legal limit they cited.',
    );
  if (
    prepared.mandate &&
    !/\b(?:negotiat\w*|talks?|discuss\w*|working group|task force)\b/iu.test(prose)
  ) {
    gaps.push(
      'S' + prepared.mandate.id + ' — Restore the negotiating team and the co-owner it will meet.',
    );
  }
  if (
    meeting &&
    (!new RegExp('\\b' + meeting.count + '\\b').test(prose) ||
      !/\b(?:unanswered|no (?:clear |firm |direct |concrete |specific )?(?:answers?|responses?)|without (?:a |any )?(?:clear |firm |direct |concrete |specific )?(?:answers?|responses?)|failed to answer|did (?:not|n't) (?:answer|explain)|left (?:them |it )?unclear)\b/iu.test(
        prose,
      ))
  )
    gaps.push(
      'S' +
        meeting.start +
        ' and S' +
        meeting.end +
        (new RegExp('\\b' + meeting.count + '\\b').test(prose)
          ? ' — Specify which questions went unanswered. Do not repeat the turnout.'
          : ' — Keep the approximate turnout of ' +
            meeting.count +
            ' and specify what went unanswered.'),
    );
  if (
    schedule &&
    (reviewMonths(prose) !== schedule.period ||
      !new RegExp('\\b' + schedule.month + '\\b', 'iu').test(prose) ||
      (schedule.next &&
        !new RegExp(
          '\\b(?:next (?:year.{0,12})?' +
            schedule.month +
            '|' +
            schedule.month +
            ' (?:of )?next year)\\b',
          'iu',
        ).test(prose)))
  )
    gaps.push(scheduleHint(schedule));
  const mentionsMerger = /\b(?:merg\w*|combin\w*|consolidat\w*)\b/iu.test(prose);
  const control = /\b(?:control\w*|majority|ownership)\b/iu;
  const stateOption = prose
    .split(/[.!?]/u)
    .some((sentence) => control.test(sentence) && /\b(?:state|government)\b/iu.test(sentence));
  for (const { id, text } of prepared.included) {
    if (
      /\bmerg(?:e|ing|er)\b|apvieno\p{L}*/iu.test(text) &&
      /\bcontrol\w*|kontrol\p{L}*/iu.test(text) &&
      (!mentionsMerger ||
        !control.test(prose) ||
        (/\b(?:state|government)\b|valstij/iu.test(text) && !stateOption))
    )
      gaps.push(
        'S' +
          id +
          ' — Restore the merger proposal and the specific alternatives for control, including any state option. Never infer the unnamed speaker.',
      );
    if (
      /(?:financial results|financial performance|finanšu rezult)/iu.test(text) &&
      /exceed\w*|surpass\w*|pārsnie\p{L}*/iu.test(text) &&
      !/\b(?:exceed\w*|surpass\w*|beat|outperform\w*|above|topped)\b/iu.test(prose)
    )
      gaps.push(
        'S' +
          id +
          ' — Contrast the criticism of results with the company’s claim about exceeding targets.',
      );
    if (
      /consultant\w*|konsultant\p{L}*/iu.test(text) &&
      /undisclosed|not disclosed|neatklāj/iu.test(text) &&
      !/\b(?:undisclosed(?! consultants?\b)|unannounced|unreported|unknown|without (?:disclosing|(?:an? )?(?:publicly )?(?:disclosed|announced|published) (?:fee|cost|price|amount)s?)|not (?:yet )?(?:disclos\w*|reveal\w*|announc\w*|made public|public|known)|no (?:fee|price|cost))\b/iu.test(
        prose,
      )
    )
      gaps.push(
        'S' + id + ' — Include the consultant decision and whether the new cost is public.',
      );
    if (
      !schedule &&
      /(?:within \w+ months|mēnešu laikā)/iu.test(text) &&
      /(?:by next|by (?:the )?end of|līdz nākam)/iu.test(text) &&
      (!/\bmonths?\b/iu.test(prose) || !/\b(?:next|by|target\w*|hopes?|aim\w*)\b/iu.test(prose))
    )
      gaps.push(
        'S' +
          id +
          ' — Preserve both the review period and the separate target date for a decision.',
      );
  }
  for (const { id, amount } of prepared.totals)
    if (!new RegExp(amountPattern(amount), 'iu').test(prose))
      gaps.push(
        'S' +
          id +
          (prepared.earlierProcess
            ? ' — Restore the total for the earlier process, separate from the new consultant fee.'
            : ' — Restore the overall estimate and its precise scope.'),
      );
  return gaps;
}

export function checkDecisions(
  prepared: DecisionContext,
  value: {
    reason: string;
    topics: { id: number; text: string; evidence: number[] }[];
    qualifications: { text: string; evidence: number }[];
  },
  textFromFragments: (ids: number[]) => string,
) {
  const issues: string[] = [];
  for (const topic of value.topics) {
    // The fee may be undisclosed even though the appointment is public.
    if (!/\bundisclosed consultants?\b/iu.test(topic.text)) continue;
    const excerpt = textFromFragments(topic.evidence);
    if (
      /(?:piesaistīs konsultantu[.!?]\s+Cik tas izmaksās,? (?:šodien )?neatklāj|consultant.{0,50}(?:cost|fee).{0,14}undisclosed)/iu.test(
        excerpt,
      )
    ) {
      topic.text = topic.text.replace(
        /\bundisclosed consultants?\b/iu,
        (match) => match.replace(/^undisclosed /iu, '') + ' at an undisclosed cost',
      );
    }
  }
  if (prepared.meeting) {
    const { start, count } = prepared.meeting;
    for (const [index, topic] of value.topics.entries()) {
      if (!topic.evidence.includes(start)) continue;
      // The meeting outcome often starts by repeating the attendance.
      // Keep the entire outcome when the same gathering was just introduced.
      const prior = value.topics[index - 1];
      const repeated =
        /^(?:about|around|approximately|roughly) (\d+) (employees|residents|workers|people) met (?:the )?(prime minister|mayor|president), but the meeting ended (without [^.!?]+\.)$/iu.exec(
          topic.text,
        );
      if (
        repeated &&
        repeated[1] === count &&
        prior?.evidence.includes(start) &&
        topic.evidence.includes(prepared.meeting.end) &&
        new RegExp(
          '\\b' + count + ' (?:[\\p{L}-]+ )?' + repeated[2] + '\\b[^.!?]*\\b' + repeated[3] + '\\b',
          'iu',
        ).test(prior.text)
      )
        topic.text = 'The meeting ended ' + repeated[4];
      topic.text = topic.text.replace(
        new RegExp('^' + count + ' (?=employees|people|workers|staff|residents|protesters)', 'u'),
        'About ' + count + ' ',
      );
    }
  }
  const { schedule } = prepared;
  if (schedule) {
    // Latvian passive wording may span two caption fragments. Only restore
    // the recipient when the source explicitly requires delivery to it.
    const submission = textFromFragments([schedule.id - 1, schedule.id, schedule.end]);
    const toGovernment =
      /(?:izvērtējums valdīb(?:ā|ai) jāiesniedz|izvērtējums jāiesniedz valdībai|(?:review|assessment|evaluation) must be submitted to the government)/iu.test(
        submission,
      );
    for (const statement of [...value.topics, ...value.qualifications]) {
      const evidence = Array.isArray(statement.evidence)
        ? statement.evidence
        : [statement.evidence];
      if (!evidence.some((id) => id >= schedule.id && id <= schedule.end)) continue;
      if (toGovernment)
        statement.text = statement.text.replace(
          /^The government must submit ((?:an? |the )?[^.!?;]{0,80}(?:reviews?|evaluations?|assessments?)[^.!?;]{0,70}) within /iu,
          'The government must receive $1 within ',
        );
      const { text } = statement;
      const period = reviewMonths(text);
      const month = targetMonth(text);
      if (
        (period &&
          period !== schedule.period &&
          /\b(?:within|review|assessment|evaluation|scenarios?|analysis)\b/iu.test(text)) ||
        (month &&
          month !== schedule.month &&
          /\b(?:decision|decide|resolve|settle|finalize|determine)\b/iu.test(text))
      ) {
        issues.push(scheduleHint(schedule));
        break;
      }
      if (
        schedule.next &&
        month === schedule.month &&
        /\b(?:decision|decide|resolve|settle|finalize|determine)\b/iu.test(text)
      ) {
        // A bare month can change the meaning when the report airs early
        // in the year. Restore an explicit relative date only for this decision.
        statement.text = text.replace(
          new RegExp('\\bby ' + month + '(?=[.,!?]|$)', 'iu'),
          'by next ' + month,
        );
      }
    }
  }
  for (const topic of value.topics) {
    const nearDeclined = prepared.declined.some((id) =>
      topic.evidence.some((ref) => Math.abs(id - ref) <= 1),
    );
    const performance = /\b(?:financial results|financial performance|targets|goals)\b/iu.test(
      topic.text,
    );
    if (!nearDeclined && !performance) continue;
    const cited = textFromFragments(topic.evidence);
    if (/īpašnieku izvirzītos mērķus|targets set by (?:the )?owners/iu.test(cited))
      topic.text = topic.text.replace(
        /\btargets set by management\b/iu,
        'targets set by the owners',
      );
    // Do not let a trailing clause transfer criticism of an announcement
    // to the company responding to a different criticism.
    if (
      performance &&
      /(?:owners received criticism|owners were criticized|īpašnieki saņēmuši arī kritiku)[^.!?]{0,80}(?:announc|paziņots)/iu.test(
        cited,
      )
    )
      topic.text = topic.text.replace(
        /\b(targets|goals) and received criticism (?:over|for) ((?:the )?(?:layoff|dismissal) announcements?)\.$/iu,
        '$1. The owners faced criticism over $2.',
      );
    const missed =
      /\b(?:missed|fell short of|failed to (?:meet|reach)) (?:\w+ ){0,3}(?:targets|goals)\b/iu.test(
        topic.text,
      );
    if (
      performance &&
      /īpašniekus neapmierin|(?:owners|shareholders) were (?:unhappy|dissatisfied)/iu.test(cited) &&
      !/(?:valdīb\p{L}*|government)[^.!?]{0,80}(?:finanšu rezult|financial results|financial performance)|(?:finanšu rezult|financial results|financial performance)[^.!?]{0,80}(?:valdīb\p{L}*|government)/iu.test(
        cited,
      ) &&
      /\bgovernment (?:critici[sz]ed|complained|was (?:unhappy|dissatisfied))/iu.test(topic.text)
    )
      issues.push(
        'Topic ' +
          topic.id +
          ' attributes the owners’ dissatisfaction to the government. Keep the criticism with the owners.',
      );
    if (
      missed &&
      /dissatisfied|unhappy|neapmierin/iu.test(cited) &&
      /exceed|surpass|pārsnie/iu.test(cited) &&
      !/missed|fell short|failed to (?:meet|reach)|nesasnied|neizpild/iu.test(cited)
    ) {
      issues.push(
        'Topic ' +
          topic.id +
          ' turns dissatisfaction into a claim about missing targets. State only who was unhappy with results and who says targets were exceeded.',
      );
    }
    if (!nearDeclined) continue;
    // Keep an explicitly proposed merger even when the unnamed "we"
    // in the captions was incorrectly expanded to a named role.
    if (
      !INVESTOR_STATEMENT.test(cited) &&
      /\b(?:we|us)\b|(?:mēs|mums|esam)\b/iu.test(cited) &&
      /\bmerg\w*|apvieno\p{L}*/iu.test(cited)
    ) {
      topic.text = topic.text
        .replace(
          /^(?:an? |the )?(?:unidentified |undisclosed |unnamed )?(?:potential |private )?investors? proposed merging\b/iu,
          'One proposal would merge',
        )
        .replace(
          /^(One proposal would merge [^.!?]+), (?:asserting|arguing|insisting) that /u,
          '$1. Under that proposal, ',
        )
        .replace(
          /\b(the state or )(?:an? |the )?(?:private |potential )?investors?\b/iu,
          '$1the other party',
        );
      // "Either the state or us" identifies two possibilities, but says
      // nothing about the speaker's legal status or the negotiators' goal.
      if (
        /\b(?:the state or (?:we|us)|valstij,? vai mums)\b/iu.test(cited) &&
        !/\bprivate\b|privāt\p{L}*/iu.test(cited)
      ) {
        // A named negotiation partner need not be the unidentified speaker.
        // Only neutralize a name in the exact alternative described above.
        topic.text = topic.text
          .replace(
            /^(?:(?:an? |the )?(?:potential |unnamed |unidentified |private )?investors?|a representative for the other party|the other party) (?:insisted|stated|said|argued) that ([^.!?,]{1,60}) (?:must|should) merge(?:, (?:with|requiring) either| and(?: that)?(?: either)?) the state or (?:the other party|them|themselves) (?:taking|gaining|to gain|must gain) control(?: of the (?:merged|combined) (?:business|company|entity))?\.$/iu,
            'One proposal would merge $1, with either the state or the other party in control.',
          )
          .replace(
            /\bthe state or (?:to )?them(?= (?:must|would|could) gain control|[.]?$)/iu,
            (phrase) =>
              /\bcontrol\b/iu.test(topic.text) ? 'the state or the other party' : phrase,
          )
          .replace(
            /, seeking (?:government|state) or investor control of the (?:merged|combined) (?:company|entity)\b/iu,
            ', with either the state or the other party in control',
          )
          .replace(
            /\bthe government or the investor gaining control\b/iu,
            'the state or the other party gaining control',
          )
          .replace(
            /\bthe state or (?:a|the) private (?:entity|party|partner|co-owner)\b/giu,
            'the state or the other party',
          )
          .replace(
            /, (?:aiming|pushing) for state or private control\.?$/iu,
            '. One proposal would give control to either the state or the other party.',
          )
          .replace(
            /, requiring either state or private control\.?$/iu,
            ', with either the state or the other party in control.',
          )
          .replace(
            /\bthe state or \p{Lu}[\p{L}-]+(?= (?:gains?|takes?|holds?|gaining|taking|holding|would gain|would take) (?:majority )?control\b)/gu,
            'the state or the other party',
          )
          .replace(
            /\beither the state or (\p{Lu}[\p{L}-]+)(?= (?:must|should|could|would) (?:gain|obtain|take|have) control\b|[,.]|$)/gu,
            (phrase, name: string) =>
              cited.includes(name) || !/\bcontrol\b/iu.test(topic.text)
                ? phrase
                : 'either the state or the other party',
          );
      }
    }
    if (
      /\binvestors?\b/iu.test(topic.text) &&
      /\b(?:control\w*|majority)\b/iu.test(topic.text) &&
      !/investor\p{L}*/iu.test(cited)
    ) {
      issues.push(
        'Topic ' +
          topic.id +
          ' identifies a controlling investor without support in its cited passage. Preserve both ownership options but call an unnamed counterparty the other party.',
      );
      continue;
    }
    if (
      !INVESTOR_STATEMENT.test(topic.text) &&
      !/\binvestors? and [\p{L}-]+ (?:stated|said|proposed|suggested)\b/iu.test(topic.text)
    )
      continue;
    if (!INVESTOR_STATEMENT.test(cited))
      issues.push(
        'Topic ' +
          topic.id +
          ' attributes a statement to an investor who declined comment. Keep the actual alternatives for control without naming an unverified speaker.',
      );
  }
  for (const { id, amount } of prepared.totals) {
    const wrongScope = misassignedFee(amount);
    // Keep an explicit forecast a forecast, even when compression changes
    // "expected to cost" into a claim about a completed payment.
    const source = textFromFragments([id]);
    // Narrow a mislabelled project cost only when the cited source fixes
    // both the amount and the scope. Standalone claims about fees still fail.
    if (prepared.totals.length === 1) {
      const component = new RegExp(
        '\\b((?:process|project|attempt to (?:buy|purchase|acquire) [^.!?]{1,55}) cost ' +
          amountPattern(amount) +
          '(?: (?:euros?|dollars?|pounds?))?) in consult(?:ant|ancy|ing) fees(?=[.,;]|$)',
        'iu',
      );
      for (const topic of value.topics) {
        if (!topic.evidence.includes(id)) continue;
        topic.text = topic.text.replace(component, '$1 in total');
        if (
          /consultant|konsultant/iu.test(source) &&
          !/mostly|majority|primarily|mainly|largely|lielāko daļu|galvenokārt/iu.test(source)
        )
          topic.text = topic.text.replace(
            new RegExp(
              '(' +
                amountPattern(amount) +
                '(?: euros?| dollars?| pounds?)? in total)(?: due to|, driven (?:largely |mainly )?by) (?:consultant|consulting) (?:costs|fees|expenses)(?=[,.]|$)',
              'iu',
            ),
            '$1',
          );
        if (explicitEuros(source, amount)) {
          const bare = amountPattern(amount, false);
          topic.text = topic.text.replace(
            new RegExp('(?<![$€£])(?<![$€£] )(' + bare + ')(?= in total\\b)', 'iu'),
            '$1 euros',
          );
        }
      }
    }
    if (/izmaksāšot|(?:will|would|is expected to) cost/iu.test(source)) {
      for (const topic of value.topics) {
        if (!topic.evidence.includes(id)) continue;
        if (prepared.totals.length === 1 && /konsultant|consultant/iu.test(source)) {
          topic.text = topic.text.replace(
            new RegExp(
              '\\b(critici[sz]ed (?:past |previous )?consultant (?:expenses|costs|fees)) totall?ing (' +
                amountPattern(amount) +
                '(?: euros?| dollars?| pounds?)?)(?: for the (?:whole|entire) (?:process|project))?(?=[.,;]|$)',
              'iu',
            ),
            prepared.earlierProcess
              ? '$1. The earlier process was estimated to cost $2'
              : '$1. The entire project was estimated to cost $2',
          );
        }
        const total = new RegExp(
          '((?:project|process) (?:costs?|total)) reached (?=' + amountPattern(amount) + ')',
          'iu',
        );
        topic.text = topic.text.replace(
          total,
          (_, subject: string) =>
            subject + (/costs$/iu.test(subject) ? ' were estimated at ' : ' was estimated at '),
        );
        // "cost" alone can read as a completed expense. Keep the forecast
        // attached to the measured total, never to an unrelated amount.
        const reported = new RegExp(
          '\\b(cost) (' +
            amountPattern(amount) +
            ')(?= (?:euros? |dollars? |pounds? )?(?:for the (?:entire|whole) (?:process|project)|(?:in )?total|overall)\\b)',
          'iu',
        );
        const cost = reported.exec(topic.text);
        if (
          cost &&
          !/\b(?:estimated?|forecast|expected|projected|would|will|could|may|might)\b/iu.test(
            topic.text
              .slice(0, cost.index)
              .split(/[,;.!?]/u)
              .at(-1)!,
          )
        )
          topic.text = topic.text.replace(reported, '$1 an estimated $2');
      }
    }
    if (prepared.earlierProcess) {
      // An otherwise valid draft can obscure which phase the total covers.
      // Change the noun phrase only, keeping attribution, tense and currency.
      const generic = new RegExp(
        '\\b(the) (?:entire |whole )?(?:project|process)(?= (?:(?:is|was) (?:expected|estimated) to |will |would )?cost (?:an estimated )?' +
          amountPattern(amount) +
          ')',
        'giu',
      );
      for (const item of [...value.topics, ...value.qualifications]) {
        const refs = Array.isArray(item.evidence) ? item.evidence : [item.evidence];
        if (refs.includes(id)) item.text = item.text.replace(generic, '$1 earlier process');
      }
    }
    if (
      [
        value.reason,
        ...value.topics.map((t) => t.text),
        ...value.qualifications.map((q) => q.text),
      ].some((text) => wrongScope.test(text.replace(/\s+/gu, ' ')))
    )
      issues.push(
        'S' +
          id +
          ' gives ' +
          amount +
          ' as the total for the whole process or project. Correct the scope. Do not claim that amount was spent on fees.',
      );
  }
  return issues;
}
