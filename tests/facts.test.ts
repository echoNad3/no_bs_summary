import { describe, expect, it } from 'vitest';
import { decisionGaps } from '../src/summary/decisions.js';
import {
  assembleFactCards,
  factQualificationHints,
  formatSourceFragments,
  sourceFragments,
  requiredQualificationFragments,
  applyFactCompression,
  factResponseSchema,
  prepareFactSource,
} from '../src/summary/facts.js';
import {
  appendQualification,
  layoutParagraphCount,
  sourceBlocks,
} from '../src/summary/coverage.js';

const source =
  'Alex announced a planned sale to support Jo and the crew. Blair accused Alex of wrongdoing. Alex denied it. The host said Blair offered no evidence. Blair sold a chain. The host speculated Blair was experiencing a mental health crisis.';

function cards() {
  return {
    format: 'source_facts_v1',
    content_type: 'simple_story',
    coverage_groups: [{ id: 1, subject: 'Alex dispute', kind: 'story' }],
    excluded: [] as { start: number; end: number }[],
    qualifications: [
      {
        topic_id: 2,
        text: 'Alex denied it; the host said Blair offered no evidence.',
        evidence: 1,
      },
    ],
    topics: [
      {
        id: 1,
        coverage_group_id: 1,
        label: 'Planned sale',
        kind: 'event',
        text: 'Alex plans a sale to support Jo and the crew.',
        evidence: [1],
      },
      {
        id: 2,
        coverage_group_id: 1,
        label: 'Disputed claims',
        kind: 'event',
        text: 'Blair accused Alex of wrongdoing.',
        evidence: [1],
      },
      {
        id: 3,
        coverage_group_id: 1,
        label: 'Public behaviour',
        kind: 'event',
        text: 'Blair sold a chain.',
        evidence: [1],
      },
    ],
    verdict: 'SKIM',
    reason: 'Interesting dispute, but repeated reactions drag out the few concrete developments.',
  };
}

describe('source-backed fact cards', () => {
  it('keeps an explicit correction to a preliminary diagnosis with the initial account', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The speaker recalls doctors initially describing the cancer as incurable.';
    const text =
      'The doctors called it incurable. A later test showed it was curable with surgery. I had the surgery and thankfully I’m fine now.';
    const result = assembleFactCards(draft, [text]);
    expect(result.points[0]?.body).toContain('after surgery');
    const noOutcome = assembleFactCards(draft, ['The doctors called it incurable.']);
    expect(noOutcome.points[0]?.body).not.toContain('after surgery');
  });

  it('requires translation when a report repeats long passages in the original language', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'Los trabajadores de la empresa se reunieron para hablar sobre las nuevas medidas.';
    draft.topics[1]!.text =
      'El equipo de ventas tiene previsto publicar sus resultados antes del final del trimestre.';
    const blocks = sourceBlocks(draft.topics.map((t) => t.text).join(' '));
    const prepared = prepareFactSource(blocks, 'es');
    expect(() => assembleFactCards(draft, blocks, prepared)).toThrow('Translate every fact');
    draft.topics[1]!.text = 'The sales team expects to release results before quarter end.';
    expect(() => assembleFactCards(draft, blocks, prepared)).not.toThrow();
  });

  it('accepts a distant financial reply only for the same company in both citations', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.topics[0]!.text = 'ABC management reported growth.';
    const blocks = sourceBlocks(
      'ABC management reported growth. A consultant attended. ' +
        'filler '.repeat(156) +
        'ABC owners criticized financial results. ABC said it exceeded its targets.',
    );
    const prepared = prepareFactSource(blocks);
    const evidence = prepared.fragments.find((f) => f.text.includes('financial results'))!.id;
    expect(evidence).toBeGreaterThan(3);
    draft.qualifications = [
      { topic_id: 1, evidence, text: 'ABC management says it exceeded owner targets.' },
    ];
    expect(() => assembleFactCards(draft, blocks, prepared)).not.toThrow();
    draft.qualifications[0]!.text = 'XYZ management says it exceeded owner targets.';
    expect(() => assembleFactCards(draft, blocks, prepared)).toThrow('outside its story');
  });

  it('rejects a quoted evidence caveat that loses which claim it applies to', () => {
    const data = cards();
    data.qualifications[0]!.text = 'There is zero neuroscience evidence for that whatsoever.';
    const blocks = sourceBlocks(
      'The host explains that certain tasks primarily use one hemisphere. The claim that emotions only use the right hemisphere is false. There is no scientific evidence for that whatsoever.',
    );
    expect(prepareFactSource(blocks).required).toEqual([1]);
    expect(() => assembleFactCards(data, blocks)).toThrow('must name the exact claim');
    data.qualifications[0]!.text =
      'The host says there is no evidence that emotions only use the right hemisphere.';
    expect(assembleFactCards(data, blocks).points[1]?.body).toContain(data.qualifications[0]!.text);
  });

  it('recovers a denial at a caption boundary only with a unique source for the name', () => {
    const draft = cards();
    draft.topics[1]!.text =
      'A report described a payment dispute involving Robin Jones and a supplier.';
    draft.qualifications = [
      { topic_id: 2, evidence: 1, text: 'With announcing yesterday that he plans legal action.' },
    ];
    const closing =
      'Jones owed a balance, a claim that he strongly denied. With announcing yesterday that he plans legal action.';
    const clear = sourceBlocks('They interviewed a donor called Robin Jones. ' + closing);
    expect(assembleFactCards(draft, clear).points[1]?.body).toContain(
      'Robin Jones denied the claim about the balance.',
    );
    for (const text of [
      closing,
      'Two donors were Robin Jones and Andrew Jones. ' + closing,
      'Robin Jones was interviewed. With announcing plans.',
    ])
      expect(() => assembleFactCards(draft, sourceBlocks(text))).toThrow(/clipped caption/);
  });
  it('keeps an authenticity dispute separate from a nearby denial of other allegations', () => {
    const draft = cards();
    draft.qualifications[0]!.text = 'Alex denied the payment allegation.';
    const blocks = sourceBlocks(
      'The attorney disputed the authenticity of the screenshots. Alex denied the payment allegation.',
    );
    expect(() => assembleFactCards(draft, blocks)).toThrow(
      'Keep the reported dispute over authenticity',
    );
    draft.qualifications.push({
      topic_id: 2,
      text: 'The attorney challenged whether the screenshots were genuine.',
      evidence: 1,
    });
    const summary = assembleFactCards(draft, blocks);
    expect(summary.points[1]?.body).toContain('whether the screenshots were genuine');
  });

  it.each([true, false])(
    'keeps three independent replies once when a lawyer discusses two claims (authenticity already present: %s)',
    (hasDispute) => {
      const draft = cards();
      draft.content_type = 'news_roundup';
      draft.topics[0]!.text = 'Dana Reed resigned after a report about supplier Robin Jones.';
      draft.topics[0]!.evidence = [1, 2];
      draft.topics[1]!.evidence = [3];
      draft.topics[2]!.evidence = [4];
      const text = [
        'Dana Reed met Robin Jones. Reed’s lawyer said that she disputed the authenticity of the letters. Reed received speaking fees. Jones owed her a balance, a claim he denied.',
        'An update said he is planning to sue her for defamation. A spokesperson for the council denied the allegations, calling the claims unsubstantiated.',
        'In other news, Blair accused Alex of wrongdoing.',
        'Finally today, Blair sold a chain.',
      ]
        .map((line) => line + ' ' + 'context '.repeat(40 - line.split(' ').length))
        .join('');
      draft.qualifications = [
        {
          topic_id: 1,
          evidence: 1,
          text: 'Reed’s lawyer said she received speaking fees. And that Jones owed her a balance, a claim he denied.',
        },
        {
          topic_id: 1,
          evidence: 2,
          text: 'announcing that he is planning to sue her for defamation.',
        },
        {
          topic_id: 1,
          evidence: 2,
          text: 'A spokesperson for the council called the claims unsubstantiated.',
        },
      ];
      if (hasDispute)
        draft.qualifications.push({
          topic_id: 1,
          evidence: 1,
          text: 'Reed’s lawyer questioned whether the letters were genuine.',
        });
      const { points } = assembleFactCards(draft, sourceBlocks(text));
      const first = points[0]!.body;
      expect(first.match(/authenticity|genuine/gu)).toHaveLength(1);
      expect(first).toContain('speaking fees.');
      expect(first.match(/Robin Jones denied the claim about the balance\./gu)).toHaveLength(1);
      expect(first.match(/unsubstantiated/gu)).toHaveLength(1);
      expect(first).toContain('The report also mentioned plans for a defamation suit.');
      expect(first).not.toContain('announcing');
      expect(
        points
          .slice(1)
          .map((point) => point.body)
          .join(' '),
      ).not.toMatch(/letters|balance|defamation/u);
    },
  );

  it('does not replace a second denial when the same attorney explains a separate payment', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.topics[1]!.text = 'Dana Reed responded to reports of improper payments.';
    const blocks = sourceBlocks(
      'Dana Reed attorney said that she disputed the authenticity of the letter. Her attorney also denied any improper payments.',
    );
    draft.qualifications = [
      { topic_id: 2, evidence: 1, text: 'Reed’s attorney denied any improper payments.' },
    ];
    const body = assembleFactCards(draft, blocks).points[1]!.body;
    expect(body).toContain(draft.qualifications[0]!.text);
    expect(body).toContain('Reed’s attorney disputed the authenticity of the letter.');
  });

  it.each(['council', 'supplier'])(
    'distinguishes an adjacent %s denial from the other reply',
    (present) => {
      const draft = cards();
      draft.content_type = 'news_roundup';
      const text = [
        'Dana Reed met Robin Jones. Jones owed a balance, a claim he denied. A spokesperson for the council denied allegations, calling the claims unsubstantiated.',
        'In other news, Blair accused Alex of wrongdoing.',
        'Finally today, Blair sold a chain.',
      ]
        .map((line) => line + ' ' + 'context '.repeat(40 - line.split(' ').length))
        .join('');
      draft.topics[0]!.text = 'The council met with a supplier over a payment dispute.';
      draft.topics[1]!.evidence = [2];
      draft.topics[2]!.evidence = [3];
      const reply =
        present === 'supplier'
          ? 'Robin Jones denied owing a balance.'
          : 'The council denied the allegations.';
      draft.qualifications = [{ topic_id: 1, evidence: 1, text: reply }];
      const body = assembleFactCards(draft, sourceBlocks(text)).points[0]!.body;
      expect(body).toContain(reply);
      expect(body.match(/Jones denied/gu)).toHaveLength(1);
      expect(body.match(/council denied/gu)).toHaveLength(1);
    },
  );

  it('accepts a closing caveat only when no other story intervenes', () => {
    const draft = cards();
    draft.content_type = 'other';
    draft.qualifications = [
      { topic_id: 1, evidence: 3, text: 'The exact reason remains unknown.' },
    ];
    const blocks = sourceBlocks(
      'A study reported its conclusions and described the process. '.repeat(60),
    );
    expect(assembleFactCards(draft, blocks).points[0]?.body).toContain('exact reason');
    draft.coverage_groups.push({ id: 2, subject: 'Separate topic', kind: 'story' });
    draft.topics[2]!.coverage_group_id = 2;
    draft.topics[2]!.evidence = [2];
    expect(() => assembleFactCards(draft, blocks)).toThrow('outside its story');
  });
  it('links a delayed roundup rebuttal only with matching subject and uninterrupted evidence', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.topics[0]!.text = 'Researchers predict better harvests.';
    draft.qualifications = [{ topic_id: 1, evidence: 4, text: 'Farmers dispute the prediction.' }];
    const blocks = sourceBlocks(
      'Researchers predict better harvests. ' +
        'word '.repeat(76) +
        'Researchers expect larger harvests. ' +
        'word '.repeat(36) +
        'Farmers dispute the prediction.',
    );
    expect(assembleFactCards(draft, blocks).points[0]?.body).toContain('Farmers dispute');
    draft.qualifications[0]!.text = 'Journalists dismiss the forecast.';
    expect(() => assembleFactCards(draft, blocks)).toThrow('outside its story');
    draft.qualifications[0]!.text = 'Farmers dispute the prediction.';
    draft.topics[0]!.text = 'Researchers predict rising interest rates.';
    expect(() => assembleFactCards(draft, blocks)).toThrow('outside its story');
    draft.topics[0]!.text = 'Researchers predict better harvests.';
    draft.excluded = [{ start: 2, end: 2 }];
    expect(() => assembleFactCards(draft, blocks)).toThrow('outside its story');
  });
  it('requires both explicit uncertainty in the lesson and a matching qualification', () => {
    const draft = cards();
    draft.content_type = 'lesson';
    draft.coverage_groups[0]!.kind = 'theme';
    draft.topics[0]!.kind = 'attributed';
    draft.topics[0]!.text = 'The network theoretically detects edges.';
    draft.qualifications = [
      { topic_id: 1, evidence: 1, text: 'This remains an unproven hypothesis.' },
    ];
    const blocks = sourceBlocks('Maybe this network detects edges.');
    expect(() => assembleFactCards(draft, blocks)).not.toThrow();
    expect(() => assembleFactCards(draft, sourceBlocks('The network detects edges.'))).toThrow(
      /attribution/,
    );
    draft.qualifications = [];
    expect(() => assembleFactCards(draft, blocks)).toThrow(/attribution/);
  });
  it('allows a lesson to explain a hypothesis before qualifying it, only for the same subject', () => {
    const draft = cards();
    draft.content_type = 'lesson';
    draft.coverage_groups[0]!.kind = 'theme';
    draft.topics[0]!.text = 'The teacher theorizes that layers might recognize shapes.';
    draft.qualifications = [
      { topic_id: 1, evidence: 7, text: 'Whether this works remains uncertain.' },
    ];
    const blocks = sourceBlocks(
      'The layers might recognize shapes. ' +
        'word '.repeat(195) +
        'Layers can recognize simple shapes. ' +
        'word '.repeat(35) +
        'Whether this works remains uncertain.',
    );
    expect(assembleFactCards(draft, blocks).points[0]?.body).toContain('remains uncertain');
    draft.topics[0]!.text = 'The teacher theorizes that planets might support life.';
    expect(() => assembleFactCards(draft, blocks)).toThrow('outside its story');
  });
  it('accepts a nearby setup note in a long lesson and rejects a distant one', () => {
    const data = cards();
    data.content_type = 'lesson';
    data.coverage_groups[0]!.kind = 'theme';
    data.topics[2]!.evidence = [182];
    data.qualifications[0] = {
      topic_id: 3,
      text: 'Windows users may need to update the path variable if their command fails.',
      evidence: 192,
    };
    const blocks = sourceBlocks('Detailed discussion of a program. '.repeat(1600));
    const result = assembleFactCards(data, blocks);
    expect(result.points[2]?.body).toContain(data.qualifications[0]!.text);
    data.qualifications[0]!.evidence = 200;
    expect(() => assembleFactCards(data, blocks)).toThrow('outside its story');
  });

  it('uses the caption surname instead of an unsupported given name across visible fields', () => {
    const data = cards();
    data.content_type = 'news_roundup';
    data.coverage_groups[0]!.subject = 'Robert Khanna response';
    data.topics[0]!.label = 'Robert Khanna proposal';
    data.topics[0]!.text = 'Thomas Massie and Robert Khanna asked colleagues to sign the petition.';
    data.qualifications[0]!.topic_id = 1;
    data.qualifications[0]!.text = 'Robert Khanna said the vote was still pending.';
    const blocks = sourceBlocks(
      'Thomas Massie supports the petition. Both Massie and Khanna are asking colleagues to sign. Khanna said the vote was still pending. President Kim commented later. In unrelated news, Robert called the hospital.',
    );
    data.topics[1]!.text = 'President Kim commented later.';
    const result = assembleFactCards(data, blocks);
    expect(result.points[0]).toEqual({
      label: 'Khanna proposal',
      body: 'Thomas Massie and Khanna asked colleagues to sign the petition. Khanna said the vote was still pending.',
    });
    expect(result.points[1]!.body).toBe('President Kim commented later.');
  });

  it('uses both headlines when unrelated news stories share a paragraph', () => {
    const data = cards();
    data.content_type = 'news_roundup';
    const labels = [
      'Campus election',
      'New rail service',
      'Flood response',
      'Book award',
      'Park repairs',
      'Robotics contest',
    ];
    const subjects = [
      'Election campaign',
      'City transit funding',
      'River flooding',
      'Literary prizes',
      'Park funding',
      'Robotics club',
    ];
    data.qualifications = [];
    data.coverage_groups = subjects.map((subject, i) => ({
      id: i + 1,
      subject,
      kind: 'story',
    }));
    data.topics = labels.map((label, i) => ({
      id: i + 1,
      coverage_group_id: i + 1,
      label,
      kind: 'event',
      text: `${label} changed on Tuesday.`,
      evidence: [1],
    }));
    const result = assembleFactCards(
      data,
      sourceBlocks('Source words with more detail. '.repeat(190)),
    );
    const mixed = result.points.find(
      ({ body }) => body.includes('Tuesday. ') && body.endsWith('Tuesday.'),
    );
    expect(mixed?.label.split(', ')).toEqual(labels.filter((label) => mixed?.body.includes(label)));
    expect(mixed?.label).toContain(', ');
  });

  it.each(['Technically', 'Again, technically'])(
    'retains an explicit caveat without copying a first-person aside starting with %s',
    (opening) => {
      const draft = cards();
      draft.qualifications[0]!.text = opening + ' speculation, but I feel like it must be true.';
      const summary = assembleFactCards(
        draft,
        sourceBlocks(
          'The narrator said this is technically speculation, but I feel like it must be true.',
        ),
      );
      expect(summary.points[1]!.body).toContain(
        'The host says this identification remains speculation.',
      );
      expect(summary.points[1]!.body).not.toContain('I feel');
    },
  );
  it('keeps all phases of a single story when the model gives them separate groups', () => {
    const draft = cards();
    draft.coverage_groups.push({ id: 2, subject: 'Public reaction', kind: 'story' });
    draft.topics[2]!.coverage_group_id = 2;
    const result = assembleFactCards(draft, sourceBlocks(source));
    expect(result.points).toHaveLength(3);
    for (const topic of draft.topics)
      expect(result.points.some(({ body }) => body.includes(topic.text))).toBe(true);
  });

  it('corrects an unrelated name in a denial when the captions explicitly identify a unique donor', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.coverage_groups.push({ id: 2, subject: 'Separate property case', kind: 'story' });
    const blocks = sourceBlocks(
      `The report named donor Dana Green. Green denied those allegations. ${'Earlier discussion. '.repeat(80)} Blair Moore was named in a property case.`,
    );
    draft.topics[2] = {
      id: 3,
      coverage_group_id: 2,
      label: 'Property case',
      kind: 'event',
      text: 'Blair Moore was named in a property case.',
      evidence: [5],
    };
    draft.qualifications = [
      { topic_id: 2, text: 'Blair Moore denied the allegations.', evidence: 1 },
    ];
    const result = assembleFactCards(draft, blocks);
    const text = result.points.map(({ body }) => body).join(' ');
    expect(text).toContain('Dana Green denied the allegations.');
    expect(text).not.toContain('Blair Moore denied');
  });

  it('splits a disproportionately long roundup story across adjacent paragraphs without detaching a caveat', () => {
    const data = cards();
    data.content_type = 'news_roundup';
    data.coverage_groups = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      subject: `Story ${i + 1}`,
      kind: 'story',
    }));
    data.topics = [1, 2, 3, 3, 3, 3, 4, 5, 6].map((group, i) => ({
      id: i + 1,
      coverage_group_id: group,
      label: `Fact ${i + 1}`,
      kind: 'event',
      text: `Fact ${i + 1} describes a concrete event ${'with details '.repeat(group === 3 ? 10 : 3).trim()}.`,
      evidence: [1],
    }));
    data.qualifications = [{ topic_id: 4, text: 'The evidence was disputed.', evidence: 1 }];
    const result = assembleFactCards(
      data,
      sourceBlocks('Original reporting and fuller context. '.repeat(180)),
    );
    expect(result.points).toHaveLength(5);
    const words = result.points.map(({ body }) => body.split(/\s+/u).length);
    expect(Math.max(...words) / Math.min(...words)).toBeLessThan(2);
    const paragraph = result.points.find(({ body }) => body.includes('Fact 4 describes'));
    expect(paragraph?.body).toContain('The evidence was disputed.');
    for (const topic of data.topics)
      expect(result.points.filter(({ body }) => body.includes(topic.text))).toHaveLength(1);
  });

  it('removes a confirmed lawsuit recruitment pitch including its verdict lead-in before generation', () => {
    const before = 'The court ordered the city to release documents.';
    const after = 'And again, back to reporting about the case.';
    const blocks = sourceBlocks(
      `${before} And speaking of lawsuits a jury reached a major platform verdict. Check if you qualify for compensation. Scan the QR code to sign up. ${after}`,
    );
    const prepared = prepareFactSource(blocks);
    expect(prepared.ads).toHaveLength(1);
    expect(prepared.promptText).toContain(before);
    expect(prepared.promptText).toContain(after);
    expect(prepared.promptText).not.toContain('platform verdict');
    expect(
      prepareFactSource(
        sourceBlocks(
          `${before} And speaking of lawsuits another court released its ruling. ${after}`,
        ),
      ).ads,
    ).toHaveLength(0);
    const data = cards();
    data.qualifications = [];
    data.topics[0]!.evidence = [prepared.ads[0]!.start];
    expect(() => assembleFactCards(data, blocks, prepared)).toThrow('excluded commercial text');
  });

  it('drops a misattributed clinical clause without losing the denial or observable actions', () => {
    const data = cards();
    const blocks = sourceBlocks(`${source} The allegations became a dispute on Instagram.`);
    data.topics[1]!.text =
      'Alex denied the allegations, calling them lies and suggesting Blair was experiencing a mental health crisis.';
    data.qualifications.push({
      topic_id: 3,
      text: 'Commentators speculate Blair was experiencing a mental health crisis.',
      evidence: 1,
    });
    const result = assembleFactCards(data, blocks);
    const bodies = result.points.map((point) => point.body).join(' ');
    expect(result.points).toHaveLength(3);
    expect(bodies).toContain('Alex denied the allegations, calling them lies.');
    expect(bodies).toContain('Blair sold a chain.');
    expect(bodies).not.toContain('mental health crisis');
  });

  it('keeps an evidence limitation when a roundup repeats only the allegation', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    const text = [
      'A council member spoke about a paid organizer.',
      'The organizer attended a local meeting.',
      'There is no evidence that the organizer was paid.',
      'In other news, the airport opened.',
      'Finally today, schools reopened.',
    ]
      .map((sentence) => sentence + ' ' + 'update '.repeat(40 - sentence.split(' ').length))
      .join('');
    draft.topics[0]!.text = 'A council member questioned an organizer.';
    draft.qualifications = [
      { topic_id: 1, evidence: 1, text: 'The council member said the organizer was paid.' },
    ];
    draft.topics[1]!.evidence = [4];
    draft.topics[2]!.evidence = [5];
    const result = assembleFactCards(draft, sourceBlocks(text));
    expect(result.points[0]?.body).toContain('no evidence that the organizer was paid.');
    expect(result.points[1]?.body).not.toContain('organizer');
    draft.qualifications = [
      { topic_id: 1, evidence: 3, text: 'There is no evidence that the organizer was paid to be.' },
    ];
    const clipped = text.replace('was paid. update update update', 'was paid to be which');
    expect(assembleFactCards(draft, sourceBlocks(clipped)).points[0]?.body).toContain(
      'There is no evidence that the organizer was paid.',
    );
    draft.qualifications[0]!.text = 'There is no evidence that the organizer was paid to be there.';
    expect(assembleFactCards(draft, sourceBlocks(clipped)).points[0]?.body).toContain(
      draft.qualifications[0]!.text,
    );
  });

  it('keeps the end of a range and the later outcome intact', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The work was expected to take three to six months before a review changed the estimate.';
    const blocks = sourceBlocks(
      'It was expected to take three to six months. A later review changed the estimate.',
    );
    expect(assembleFactCards(draft, blocks).points[0]!.body).toBe(draft.topics[0]!.text);
  });

  it('recognizes a fee that was already described as undisclosed', () => {
    const prepared = prepareFactSource(
      sourceBlocks(
        'The whole project cost €6 million. A consultant will be hired at an undisclosed fee. A review is due within three months.',
      ),
    );
    expect(
      decisionGaps(prepared, 'A new consultant will be hired.').some((x) =>
        x.includes('consultant decision'),
      ),
    ).toBe(true);
    for (const wording of [
      'without a disclosed fee',
      'without disclosed fees',
      'without disclosing the cost',
    ])
      expect(
        decisionGaps(prepared, 'A new consultant will be hired ' + wording + '.').some((x) =>
          x.includes('consultant decision'),
        ),
      ).toBe(false);
  });

  it('preserves the event while discarding a false relative date', () => {
    const blocks = sourceBlocks(
      'A podcast aired two months ago. The report came out three weeks after the event.',
    );
    const data = cards();
    data.qualifications = [];
    data.topics[0]!.text = 'Two months prior to the investigation, a podcast aired.';
    data.topics[1]!.text = 'Three weeks after the event, the report came out.';
    data.topics[2]!.text = 'The podcast aired two months ago.';
    const result = assembleFactCards(data, blocks);
    expect(result.points.map(({ body }) => body)).toEqual([
      'A podcast aired.',
      'Three weeks after the event, the report came out.',
      'The podcast aired two months ago.',
    ]);
    data.topics[0]!.text = 'The podcast aired two months before the investigation.';
    expect(assembleFactCards(data, blocks).points[0]!.body).toBe('The podcast aired.');
  });

  it('does not extend one person’s separate unfollow to the whole team', () => {
    const blocks = sourceBlocks(
      'The entire team unfollowed a cast member and Jo recently unfollowed them as well, as well as also unfollowing Alex.',
    );
    const data = cards();
    data.qualifications = [];
    data.topics[0]!.text = 'The team and Jo recently unfollowed both Blair and Alex.';
    data.topics[1]!.text = 'Jo also unfollowed Alex.';
    const result = assembleFactCards(data, blocks);
    expect(result.points[0]!.body).toBe('The team and Jo recently unfollowed Blair.');
    expect(result.points[1]!.body).toBe('Jo also unfollowed Alex.');
    data.topics[0]!.text = 'The host cites the crew and Jo unfollowing Blair and Alex.';
    expect(assembleFactCards(data, blocks).points[0]!.body).toBe(
      'The host cites the crew and Jo unfollowing Blair.',
    );
  });

  it('keeps a nearby denial of a named accuser without assigning an unlabelled reply to anyone', () => {
    const draft = cards();
    draft.qualifications = [];
    const intro = 'On Instagram, Blair made allegations against Alex. ' + 'context '.repeat(27);
    const blocks = sourceBlocks(
      intro + 'One speaker replied, >> "Everything Blair said is a [ __ ] lie."',
    );
    const reply = 'A reply in the clip calls Blair’s claims false.';
    expect(assembleFactCards(draft, blocks).points[1]?.body).toContain(reply);
    draft.qualifications = [{ topic_id: 2, evidence: 1, text: 'Alex denied the allegations.' }];
    expect(assembleFactCards(draft, blocks).points[1]?.body).not.toContain(reply);
    draft.qualifications = [];
    for (const text of [
      'A guest replied: Everything Chris said was false.',
      'Is everything Blair said a lie?',
      'A guest replied: Everything Blair said is true.',
    ])
      expect(assembleFactCards(draft, sourceBlocks(intro + text)).points[1]?.body).not.toContain(
        'A reply',
      );
  });
  it('keeps the reported amount and lack of proof while dropping an unsupported crowd reaction', () => {
    const data = cards();
    const blocks = sourceBlocks(
      'On Instagram, Alex said he invested about $3.7 million in the Maple Club. Someone invested $8 million in a different project. Blair made allegations. He offered no proof. The burden of proof falls on the accuser. Blair sold his chain. I hope Blair gets the help he needs.',
    );
    data.topics[0]!.text = 'Alex said he invested millions of dollars into the Maple Club.';
    data.topics[2]!.text =
      'Blair sold his chain, prompting widespread concern over his mental state.';
    data.topics[2]!.evidence = [2];
    data.qualifications[0]!.text = 'The burden of proof falls on the accuser.';
    const body = assembleFactCards(data, blocks)
      .points.map((point) => point.body)
      .join(' ');
    expect(body).toContain('Alex said he invested about $3.7 million into the Maple Club.');
    expect(body).toContain('A commentator says no proof was offered for the allegation.');
    expect(body).toContain('Blair sold his chain.');
    expect(body).not.toContain('widespread concern');
  });

  it('keeps an allegation at the source’s level of specificity', () => {
    const data = cards();
    data.qualifications = [];
    data.topics[0]!.text =
      'Blair accused Alex of grooming a friend and coercing him into illicit acts.';
    data.topics[1]!.text = 'Blair accused Alex of taking the network Wi-Fi connections.';
    const blocks = sourceBlocks(
      'Blair posted allegations on Instagram. Blair accused Alex of grooming a friend and encouraging him to do things for clout. Blair also accused Alex of taking the good connections for himself.',
    );
    const points = assembleFactCards(data, blocks).points;
    expect(points[0]?.body).toContain('encouraging him to engage in illicit acts');
    expect(points[1]?.body).toContain('taking the network connections');
  });

  it('removes a broken sentence tail from a revision and preserves an existing dotted code name', () => {
    const data = cards();
    data.topics[1]!.text = 'The instructor calls requests.get.';
    const original = factResponseSchema.parse(data);
    const topics = original.topics.map(({ id, label, text }) => ({ id, label, text }));
    topics[0]!.text = 'Python 3 receives maintenance.als';
    const result = applyFactCompression(original, { topics });
    expect(result.topics[0]?.text).toBe('Python 3 receives maintenance.');
    expect(result.topics[1]?.text).toBe('The instructor calls requests.get.');
  });

  it('preserves every source word, order and exact character location across blocks and cues', () => {
    const text = `${'ordinary source words '.repeat(260)}And speaking of lawsuits this is a sponsor. And again, back to the main discussion. ${'ending words '.repeat(75)}`;
    const blocks = sourceBlocks(text);
    const normalized = blocks.join(' ');
    const fragments = sourceFragments(blocks);
    expect(fragments.map((fragment) => fragment.text).join(' ')).toBe(normalized);
    for (const [index, fragment] of fragments.entries()) {
      expect(fragment.id).toBe(index + 1);
      expect(normalized.slice(fragment.start, fragment.end)).toBe(fragment.text);
      expect(fragment.text.split(/\s+/u).length).toBeLessThanOrEqual(40);
    }
    expect(fragments.some((f) => f.text.startsWith('And speaking of lawsuits'))).toBe(true);
    expect(fragments.some((f) => f.text.startsWith('And again, back to'))).toBe(true);
    expect(formatSourceFragments(blocks)).toContain('[S1] ordinary');
    expect(formatSourceFragments(blocks)).not.toContain('SOURCE BLOCK');
  });

  it('assembles exactly three paragraphs and keeps the caveat with its claim without rewriting', () => {
    const result = assembleFactCards(cards(), sourceBlocks(source));
    expect(result.points).toHaveLength(3);
    expect(result.points[0]!.body).toBe(cards().topics[0]!.text);
    expect(result.points[1]!.body).toBe(
      `${cards().topics[1]!.text} ${cards().qualifications[0]!.text}`,
    );
    expect(result.points[2]!.body).toBe(cards().topics[2]!.text);
    expect(factQualificationHints(sourceBlocks(source))).toContain(1);
  });

  it.each(['topic', 'qualification', 'commercial start', 'commercial end'])(
    'rejects nonexistent source IDs for %s',
    (field) => {
      const data = cards();
      if (field === 'topic') data.topics[0]!.evidence = [999];
      if (field === 'qualification') data.qualifications[0]!.evidence = 999;
      if (field === 'commercial start') data.excluded = [{ start: 999, end: 999 }];
      if (field === 'commercial end') data.excluded = [{ start: 1, end: 999 }];
      expect(() => assembleFactCards(data, sourceBlocks(source))).toThrow(
        'original source fragment',
      );
    },
  );

  it('rejects invalid references before grouping, including duplicate and unused IDs', () => {
    const invalid = [
      { ...cards(), topics: [...cards().topics, cards().topics[0]] },
      { ...cards(), coverage_groups: [...cards().coverage_groups, cards().coverage_groups[0]] },
      { ...cards(), coverage_groups: [{ id: 99, subject: 'Unknown', kind: 'story' }] },
      {
        ...cards(),
        coverage_groups: [...cards().coverage_groups, { id: 99, subject: 'Unused', kind: 'story' }],
      },
      { ...cards(), qualifications: [{ topic_id: 99, text: 'Uncertainty.', evidence: 1 }] },
    ];
    for (const data of invalid)
      expect(() => assembleFactCards(data, sourceBlocks(source))).toThrow();
  });

  it('rejects reversed and overlapping commercial ranges and any facts or caveats citing them', () => {
    const blocks = sourceBlocks(source);
    for (const excluded of [
      [{ start: 2, end: 1 }],
      [{ start: 1, end: 1 }],
      [
        { start: 1, end: 2 },
        { start: 2, end: 2 },
      ],
    ]) {
      expect(() => assembleFactCards({ ...cards(), excluded }, blocks)).toThrow();
    }
    const data = cards();
    data.qualifications = [];
    data.excluded = [{ start: 1, end: 1 }];
    expect(() => assembleFactCards(data, blocks)).toThrow('excluded commercial text');
  });

  it('resolves repeated source text by its actual ID rather than ambiguous copied quotes', () => {
    const repeated = Array.from({ length: 120 }, () => 'repeat').join(' ');
    const data = cards();
    data.qualifications = [];
    data.excluded = [{ start: 2, end: 2 }];
    data.topics.forEach((topic) => {
      topic.evidence = [1];
    });
    expect(assembleFactCards(data, sourceBlocks(repeated)).points).toHaveLength(3);
  });

  it('groups all ten stories into five balanced paragraphs and keeps every qualification', () => {
    const data = cards();
    data.content_type = 'news_roundup';
    data.coverage_groups = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      subject: `Story ${i + 1}`,
      kind: 'story',
    }));
    data.topics = data.coverage_groups.map((group) => ({
      id: group.id,
      coverage_group_id: group.id,
      label: group.subject,
      kind: 'event',
      text: `Actor ${group.id} took a concrete action with a distinct outcome.`,
      evidence: [1],
    }));
    data.qualifications = [{ topic_id: 4, text: 'The claim remains disputed.', evidence: 1 }];
    const result = assembleFactCards(data, sourceBlocks(`${source} ${'context '.repeat(900)}`));
    expect(result.points).toHaveLength(5);
    const prose = result.points.map((point) => point.body).join(' ');
    for (const topic of data.topics) expect(prose.split(topic.text)).toHaveLength(2);
    expect(result.points.find((point) => point.body.includes('Actor 4'))!.body).toContain(
      'The claim remains disputed.',
    );
  });

  it('keeps three paragraphs for a short roundup even when it inventories ten stories', () => {
    const data = cards();
    data.content_type = 'news_roundup';
    data.coverage_groups = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      subject: `Story ${i + 1}`,
      kind: 'story',
    }));
    data.topics = data.coverage_groups.map((group) => ({
      id: group.id,
      coverage_group_id: group.id,
      label: group.subject,
      kind: 'event',
      text: `Actor ${group.id} acted.`,
      evidence: [1],
    }));
    expect(
      assembleFactCards(data, sourceBlocks(source.replace('denied', 'answered'))).points,
    ).toHaveLength(3);
  });

  it.each([
    'Observers speculated Blair was experiencing a mental health crisis.',
    'The host attributed the behaviour to a mental health crisis.',
    'Blair sold a chain; observers viewed the behaviour as a mental health crisis.',
  ])('accepts explicit same-sentence interpretations: %s', (text) => {
    const data = cards();
    data.topics[2]!.text = text;
    expect(assembleFactCards(data, sourceBlocks(source)).points[2]!.body).toBe(text);
  });

  it.each([
    'Blair is experiencing a mental health crisis.',
    'Blair is experiencing a mental health crisis. The host said so.',
  ])('rejects an unqualified diagnosis: %s', (text) => {
    const data = cards();
    data.topics[2]!.text = text;
    expect(() => assembleFactCards(data, sourceBlocks(source))).toThrow(
      'mental-health interpretation',
    );
  });

  it('requires explicit noncommercial source denials and evidence limitations to survive compression', () => {
    const data = cards();
    data.qualifications = [];
    expect(requiredQualificationFragments(sourceBlocks(source))).toContain(1);
    expect(() => assembleFactCards(data, sourceBlocks(source))).toThrow(
      'Preserve the explicit denial',
    );
    data.qualifications = cards().qualifications;
    expect(assembleFactCards(data, sourceBlocks(source)).points[1]!.body).toContain(
      'offered no evidence',
    );
  });

  it('rejects a denial assigned to a person named only in a different story', () => {
    const data = cards();
    data.content_type = 'news_roundup';
    data.coverage_groups.push({ id: 2, subject: 'Building sale', kind: 'story' });
    data.topics[2] = {
      id: 3,
      coverage_group_id: 2,
      label: 'Building sale',
      kind: 'event',
      text: 'Dana Green sold the building.',
      evidence: [5],
    };
    data.qualifications[0]!.text = 'Dana Green denied it.';
    const blocks = sourceBlocks(
      `${source} ${'additional context '.repeat(70)} Dana Green sold the building.`,
    );
    expect(() => assembleFactCards(data, blocks)).toThrow('name from an unrelated story');

    data.topics[0]!.text = 'The original account includes this further detail. '.repeat(30);
    expect(() => assembleFactCards(data, blocks)).toThrow(
      /name from an unrelated story[\s\S]*at most 210 words/u,
    );
  });

  it('requires coverage of a later explicitly introduced story and allows a marked sponsor break', () => {
    const blocks = sourceBlocks(
      `${source} ${'earlier discussion '.repeat(70)} Finally today a city council approved a transit extension.`,
    );
    const anchor = sourceFragments(blocks).find((part) => part.text.includes('Finally today'))!.id;
    const data = cards();
    data.content_type = 'news_roundup';
    expect(() => assembleFactCards(data, blocks)).toThrow('no emitted story cites its opening');
    const excluded = [{ start: anchor, end: anchor }];
    expect(assembleFactCards({ ...data, excluded }, blocks).points).toHaveLength(3);
    data.coverage_groups.push({ id: 2, subject: 'Transit extension', kind: 'story' });
    data.topics.push({
      id: 4,
      coverage_group_id: 2,
      label: 'Transit extension',
      kind: 'event',
      text: 'A city council approved a transit extension.',
      evidence: [anchor],
    });
    expect(
      assembleFactCards(data, blocks)
        .points.map((point) => point.body)
        .join(' '),
    ).toContain('approved a transit extension');
  });

  it('adds missing sentence separators without changing factual words', () => {
    const data = cards();
    data.topics[1]!.text = 'Blair accused Alex of wrongdoing';
    data.qualifications[0]!.text = 'Alex denied it; the host said Blair offered no evidence';
    expect(assembleFactCards(data, sourceBlocks(source)).points[1]!.body).toBe(
      'Blair accused Alex of wrongdoing. Alex denied it; the host said Blair offered no evidence.',
    );
  });

  it('compresses prose by original ID while keeping all protected fields in code', () => {
    const original = factResponseSchema.parse(cards());
    const edits = cards().topics.map(({ id, label, text }) => ({ id, label, text }));
    edits[0]!.text = 'Alex plans support for Jo and the crew.';
    const changed = {
      qualifications: [],
      topics: [...edits].reverse().map((edit) => ({ ...edit, kind: 'attributed', evidence: [9] })),
    };
    const result = applyFactCompression(original, changed);
    expect(result).toEqual({
      ...original,
      topics: original.topics.map((topic, index) => ({ ...topic, ...edits[index] })),
    });
    expect(() => applyFactCompression(original, { topics: edits.slice(1) })).toThrow();
    expect(() =>
      applyFactCompression(original, { topics: [edits[0], edits[0], edits[2]] }),
    ).toThrow();
    expect(() =>
      applyFactCompression(original, { topics: [edits[0], edits[1], { ...edits[2], id: 99 }] }),
    ).toThrow();
  });
});

it('allows long, dense narratives to fit evidence without expanding short sources', () => {
  const topics = Array.from({ length: 7 }, () => ({ text: 'a substantive detail '.repeat(9) }));
  const draft = { content_type: 'simple_story', coverage_groups: [{}], topics };
  expect(layoutParagraphCount(draft, 3259)).toBe(4);
  expect(layoutParagraphCount(draft, 700)).toBe(3);
  expect(layoutParagraphCount({ ...draft, topics: topics.slice(1) }, 3259)).toBe(4);
  expect(layoutParagraphCount({ ...draft, topics: topics.slice(1) }, 863)).toBe(4);
  expect(layoutParagraphCount({ ...draft, topics: topics.slice(1) }, 800)).toBe(3);
  expect(
    layoutParagraphCount(
      { ...draft, topics: topics.map(() => ({ text: 'One short fact.' })) },
      863,
    ),
  ).toBe(3);
  expect(layoutParagraphCount({ ...draft, topics: [...topics, ...topics.slice(1, 4)] }, 2038)).toBe(
    5,
  );
});

describe('cross-video regression cases', () => {
  it('distinguishes a digit count from the output range only when the classes are explicit', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.content_type = 'lesson';
    draft.topics[0]!.text =
      'The host explains that the network converts a pixel grid into a single digit output from 0 to 10.';
    const source = 'The output layer has 10 neurons, each representing one of the digits.';
    expect(assembleFactCards(draft, sourceBlocks(source)).points[0]?.body).toBe(
      'The network converts a pixel grid into one of ten digits.',
    );
    expect(
      assembleFactCards(draft, sourceBlocks('There are 11 output classes.')).points[0]?.body,
    ).toContain('from 0 to 10');
    draft.topics[0]!.text = 'The network outputs a digit classification between 0 and 10.';
    expect(assembleFactCards(draft, sourceBlocks(source)).points[0]?.body).toBe(
      'The network outputs one of ten digits.',
    );
  });

  it('corrects a loose output range only when the source explicitly assigns ten digit classes', () => {
    const draft = cards();
    draft.content_type = 'lesson';
    draft.qualifications = [];
    const wording = 'Neural networks output a single number between 0 and 10.';
    draft.topics[0]!.text = wording;
    expect(
      assembleFactCards(
        draft,
        sourceBlocks('The output layer has ten neurons, each representing one of the digits.'),
      ).points[0]?.body,
    ).toBe('Neural networks output one of ten digits.');
    expect(
      assembleFactCards(draft, sourceBlocks('A continuous rating from 0 to 10.')).points[0]?.body,
    ).toBe(wording);
  });

  it('keeps follow-ups as review cues without forcing a duplicate story near the opening', () => {
    const source = prepareFactSource(
      sourceBlocks("We've got to talk about another case. The judge later ruled on this case."),
    );
    expect(source.followUps).toEqual([1]);
    expect(source.transitions).toEqual([]);
    expect(prepareFactSource(sourceBlocks('In other news, the vote passed.')).transitions).toEqual([
      1,
    ]);
  });

  it('separates dialogue repetitions from speeds in both the verdict and summary', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.content_type = 'lesson';
    draft.reason = 'Jump to the three-speed shadowing exercise for speaking practice.';
    draft.topics[0]!.text = 'The hosts read a dialogue at three speeds.';
    const source =
      'Wir hören das Gespräch dreimal. Wenn wir es ein drittes Mal hören, übernimmst du meine Rolle.';
    const out = assembleFactCards(draft, sourceBlocks(source));
    expect(out.points[0]?.body).toContain('in three rounds');
    expect(out.reason).toContain('three-round');
    const speeds = source + ' Wir üben in drei verschiedenen Geschwindigkeiten.';
    expect(assembleFactCards(draft, sourceBlocks(speeds)).points[0]?.body).toContain(
      'at three speeds',
    );
  });

  it('describes the speaking role only when the practice instructions also give the two speeds', () => {
    const draft = cards();
    draft.content_type = 'lesson';
    draft.qualifications = [];
    draft.topics[0]!.text = 'Learners listen to a dialogue three times at varying speeds.';
    const base =
      'Wir hören das Gespräch dreimal. Wenn wir es ein drittes Mal hören, übernimmst du meine Rolle.';
    expect(assembleFactCards(draft, sourceBlocks(base)).points[0]?.body).toBe(
      draft.topics[0]!.text,
    );
    expect(
      assembleFactCards(draft, sourceBlocks(base + ' Erst langsamer, dann schneller.')).points[0]
        ?.body,
    ).toContain("then take one speaker's role");
  });

  it('does not repeat a denied dismissal or a project-total explanation with no new facts', () => {
    const denial =
      'The minister denied ordering the dismissals, citing legal limits on government interference.';
    const statement =
      'The minister denies involvement in the dismissals, citing legal limits on government interference.';
    expect(appendQualification(denial, statement)).toBe(denial);
    for (const other of [
      statement.replace('minister', 'chair'),
      statement.replace('dismissals', 'payments'),
      statement.replace('.', ' since May.'),
    ])
      expect(appendQualification(denial, other)).toContain(other);
    const total = 'Officials expect to spend 8 million dollars for the entire project.';
    const scope =
      'The 8 million dollar figure covers the whole project cost rather than specific component fees.';
    expect(appendQualification(total, scope)).toBe(total);
    expect(appendQualification(total, scope.replace('dollar', 'euro'))).toContain('euro');
    expect(
      appendQualification(total + ' Consultants received 2 million dollars.', scope),
    ).toContain(scope);
  });
  it('groups an out-of-order practice example with the first lesson instead of repeating a jump', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.content_type = 'lesson';
    draft.topics = [1, 2, 3, 1].map((evidence, index) => ({
      ...draft.topics[0]!,
      id: index + 1,
      evidence: [evidence],
      label: ['Verbs', 'Commuting', 'Dialogue', 'Practice'][index]!,
      text:
        index === 0
          ? 'A short opening.'
          : index === 3
            ? 'A short example.'
            : 'A detailed explanation of this part of the lesson.',
    }));
    const result = assembleFactCards(draft, sourceBlocks('word '.repeat(120)), undefined, true);
    expect(result.points[0]?.body).toContain('A short opening. A short example.');
    expect(new Set(result.pointOffsets).size).toBe(3);
  });
  it('keeps a named speaker separate from a title introduced in another clip', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.qualifications = [];
    draft.topics[0]!.text = 'Former ABC host Jordan Lee criticized the decision.';
    const blocks = sourceBlocks(
      'Actor Jordan Lee criticized the decision. ' +
        'context '.repeat(45) +
        'Former ABC host Sam Cole agreed.',
    );
    expect(assembleFactCards(draft, blocks).points[0]?.body).toBe(
      'Jordan Lee criticized the decision.',
    );
    expect(assembleFactCards(draft, sourceBlocks(draft.topics[0]!.text)).points[0]?.body).toBe(
      draft.topics[0]!.text,
    );
  });
  it('gives a dense worked example space for its caveats while keeping short lessons compact', () => {
    const lesson = {
      content_type: 'lesson',
      coverage_groups: [{}],
      topics: Array.from({ length: 5 }, () => ({ text: 'a substantive detail '.repeat(12) })),
    };
    expect(layoutParagraphCount(lesson, 3200)).toBe(4);
    expect(layoutParagraphCount(lesson, 700)).toBe(3);
    expect(
      layoutParagraphCount(
        { ...lesson, topics: lesson.topics.map(() => ({ text: 'A short example.' })) },
        3200,
      ),
    ).toBe(3);
  });
  it('keeps a later expungement with the conviction, but distinguishes a pending request', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.qualifications = [];
    draft.topics[0]!.text = 'Alex was convicted and received probation.';
    const source =
      'Alex received probation. A judge granted his request to have the conviction expunged.';
    expect(() => assembleFactCards(draft, sourceBlocks(source))).toThrow('later expunged');
    expect(() =>
      assembleFactCards(draft, sourceBlocks(source.replace('granted', 'has not granted'))),
    ).not.toThrow();
    draft.topics[0]!.text += ' A judge later expunged the conviction.';
    expect(() => assembleFactCards(draft, sourceBlocks(source))).not.toThrow();
  });

  it('rejects invented doubts but keeps a narrator’s own uncertainty', () => {
    const draft = cards();
    draft.qualifications[0]!.text = 'The traveler has no objective proof of the encounter.';
    const line = 'The traveler meets a guide who tells them about the universe.';
    expect(() => assembleFactCards(draft, sourceBlocks(line))).toThrow('unsupported judgment');
    expect(() =>
      assembleFactCards(draft, sourceBlocks(line + ' The traveler says there is no proof.')),
    ).not.toThrow();
  });

  it('keeps the worked lesson ahead of a channel plug', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.content_type = 'lesson';
    draft.topics.push({
      ...draft.topics[0]!,
      id: 4,
      text: 'Download the free PDF from the link in the description.',
    });
    const blocks = sourceBlocks(
      'If the number is odd, multiply by three and add one. Download the free PDF from the link in the description.',
    );
    expect(prepareFactSource(blocks).examples).toEqual([1]);
    expect(
      assembleFactCards(draft, blocks)
        .points.map((p) => p.body)
        .join(' '),
    ).not.toContain('free PDF');
  });

  it('keeps both headlines when one roundup group contains distinct cards', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.qualifications = [];
    draft.coverage_groups = [1, 2, 3].map((id) => ({
      id,
      subject: 'Headline ' + id,
      kind: 'story',
    }));
    draft.topics = ['Election results', 'Budget vote', 'Court ruling', 'Transit strike'].map(
      (label, i) => ({
        ...draft.topics[0]!,
        id: i + 1,
        coverage_group_id: Math.max(i, 1),
        label,
        text: label + ' prompted a response from the public.',
      }),
    );
    expect(
      assembleFactCards(
        draft,
        sourceBlocks('Election and budget news followed by court and transit updates.'),
      ).points[0]?.label,
    ).toBe('Election results, Budget vote');
  });
  it.each(['reveals', 'tells', 'told', 'assures', 'informed', 'advises'])(
    'recognizes a speaker who %s someone something',
    (verb) => {
      const draft = cards();
      draft.qualifications = [];
      draft.topics[0]!.kind = 'attributed';
      draft.topics[0]!.text = 'The guide ' + verb + ' the traveler the truth about their journey.';
      expect(() =>
        assembleFactCards(draft, sourceBlocks('The guide explains their journey.')),
      ).not.toThrow();
    },
  );
});

describe('business reporting', () => {
  it('keeps the recipient of a review distinct from the party submitting it', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The government must submit development scenario reviews within three months.';
    const decision = ' Premjers vēlas, lai izšķirtos līdz nākamā gada septembrim.';
    const blocks = sourceBlocks('Izvērtējums valdībā jāiesniedz trīs mēnešu laikā.' + decision);
    expect(assembleFactCards(draft, blocks).points[0]?.body).toContain('government must receive');
    const other = sourceBlocks('Valdībai jāiesniedz izvērtējums trīs mēnešu laikā.' + decision);
    expect(assembleFactCards(draft, other).points[0]?.body).toContain('government must submit');
  });
  it('distinguishes missing deadlines from contradictions in cited evidence', () => {
    const blocks = sourceBlocks(
      'Izvērtējums jāiesniedz trīs mēnešu laikā. Premjers vēlas, lai izšķirtos līdz nākamā gada septembrim.',
    );
    const prepared = prepareFactSource(blocks);
    expect(prepared.schedule).toMatchObject({ period: 3, month: 'September' });
    const correct =
      'The review is due within three months. The prime minister wants a decision by next September.';
    expect(decisionGaps(prepared, correct)).toEqual([]);
    expect(decisionGaps(prepared, 'The review is due in 3 months.')).toHaveLength(1);
    const draft = cards();
    draft.qualifications = [];
    for (const wrong of [
      correct.replace('three', 'six'),
      correct.replace('September', 'October'),
    ]) {
      draft.topics[0]!.text = wrong;
      expect(decisionGaps(prepared, wrong)).toHaveLength(1);
      expect(() => assembleFactCards(draft, blocks)).toThrow(/3 months.*September/);
    }
    draft.topics[0]!.text = correct.replace('three', '3');
    expect(() => assembleFactCards(draft, blocks)).not.toThrow();
  });

  it('checks a different English schedule across a caption break without confusing unrelated dates', () => {
    const blocks = sourceBlocks(
      'Background '.repeat(34) +
        'The review is due within four months. The mayor wants a decision by next June. ' +
        'context '.repeat(65) +
        'A different review takes eight months.',
    );
    const prepared = prepareFactSource(blocks);
    expect(prepared.schedule).toEqual({ id: 1, end: 2, period: 4, month: 'June', next: true });
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text = 'The mayor seeks a decision by next July.';
    draft.topics[0]!.evidence = [2];
    expect(() => assembleFactCards(draft, blocks)).toThrow(/4 months.*June/);
    draft.topics[0]!.text = 'The mayor seeks a decision by June.';
    draft.topics[2]!.text = 'A different review takes eight months.';
    draft.topics[2]!.evidence = [3];
    expect(assembleFactCards(draft, blocks).points[0]!.body).toContain('by next June.');
  });

  it('does not equate shareholder dissatisfaction with missing a target', () => {
    const blocks = sourceBlocks(
      'Owners were unhappy with results. Management says it exceeded all goals.',
    );
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text = 'Owners said the firm missed its targets.';
    expect(() => assembleFactCards(draft, blocks)).toThrow('dissatisfaction');
    draft.topics[0]!.text = 'The government criticized the company’s financial results.';
    expect(() => assembleFactCards(draft, blocks)).toThrow('owners’ dissatisfaction');
    const disputedResults = sourceBlocks(
      'Īpašniekus neapmierināja finanšu rezultāti. Valdībā kritizēja paziņojumu par atlaišanu.',
    );
    expect(() => assembleFactCards(draft, disputedResults)).toThrow('owners’ dissatisfaction');
    draft.topics[0]!.text = 'Owners said the firm missed its targets.';
    const disputed = sourceBlocks(
      'Owners were unhappy because the firm missed its targets. Management says it exceeded all goals.',
    );
    expect(() => assembleFactCards(draft, disputed)).not.toThrow();
  });

  it('asks for both the size of the gathering and the outcome only when supported', () => {
    const first = 'About 350 residents gathered at the town meeting.';
    const prepared = prepareFactSource(sourceBlocks(first + ' Their questions went unanswered.'));
    expect(decisionGaps(prepared, first)).toHaveLength(1);
    expect(decisionGaps(prepared, 'Residents left without answers.')).toHaveLength(1);
    expect(decisionGaps(prepared, 'Roughly 350 residents left without answers.')).toEqual([]);
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text = '350 residents left without answers.';
    expect(
      assembleFactCards(draft, sourceBlocks(first + ' Their questions went unanswered.')).points[0]
        ?.body,
    ).toBe('About 350 residents left without answers.');
    expect(
      prepareFactSource(sourceBlocks(first + ' Officials explained the proposal.')).meeting,
    ).toBeUndefined();
  });
  it('keeps the meeting outcome without repeating an identical turnout', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text = 'About 350 residents gathered to question the mayor.';
    draft.topics[1]!.text =
      'Approximately 350 residents met the mayor, but the meeting ended without clear answers.';
    const blocks = sourceBlocks(
      'About 350 residents met with the mayor. Their questions went unanswered.',
    );
    expect(assembleFactCards(draft, blocks).points[1]?.body).toBe(
      'The meeting ended without clear answers.',
    );
    draft.topics[0]!.text = 'About 350 residents protested at a park.';
    expect(assembleFactCards(draft, blocks).points[1]?.body).toBe(draft.topics[1]!.text);
  });

  it('keeps criticism of the announcement with the owners only when supported', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The company said it exceeded targets and received criticism over layoff announcements.';
    const blocks = sourceBlocks('The owners were criticized for how they announced the layoffs.');
    expect(assembleFactCards(draft, blocks).points[0]?.body).toBe(
      'The company said it exceeded targets. The owners faced criticism over layoff announcements.',
    );
    expect(
      assembleFactCards(draft, sourceBlocks('Managers announced the layoffs.')).points[0]?.body,
    ).toBe(draft.topics[0]!.text);
  });

  it('keeps the specific legal reason once and preserves the denial', () => {
    const base =
      'Prime Minister Smith denied ordering the dismissals, stating that the law forbids government interference in board matters.';
    const caveat =
      'The Prime Minister stated that the law prohibits government intervention in the board matters of a commercial company.';
    expect(appendQualification(base, caveat)).toBe(
      'Prime Minister Smith denied ordering the dismissals. ' + caveat,
    );
    expect(appendQualification(base, caveat.replace('Prime Minister', 'Mayor'))).toContain(base);
  });

  it('distinguishes criticism for a quoted claim from an unattributed assertion', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.kind = 'attributed';
    const evidence = sourceBlocks('Sam claimed the project was viable. Others disagreed.');
    draft.topics[0]!.text = 'Sam faced public criticism for claiming the project was viable.';
    expect(() => assembleFactCards(draft, evidence)).not.toThrow();
    draft.topics[0]!.text = 'Sam faced public criticism. The project was viable.';
    expect(() => assembleFactCards(draft, evidence)).toThrow(/attribution/);
    const remarks = sourceBlocks('Sam mocked the project as a waste of time.');
    draft.topics[0]!.text = 'Sam mocked the project as a waste of time.';
    expect(() => assembleFactCards(draft, remarks)).not.toThrow();
    draft.topics[0]!.text = 'Sam mocked the project. It was a waste of time.';
    expect(() => assembleFactCards(draft, remarks)).toThrow(/attribution/);
    draft.topics[0]!.text = 'Sam states the project was created for teachers.';
    expect(() => assembleFactCards(draft, sourceBlocks(draft.topics[0]!.text))).not.toThrow();
  });

  it('drops only the redundant fee caveat for the same hire', () => {
    const body = 'The cabinet hired new consultants, though their costs remain undisclosed.';
    const fee = 'The price for the new consultants was not disclosed.';
    expect(appendQualification(body, fee)).toBe(body);
    const hiring = 'The minister did not disclose the cost of hiring new consultants.';
    expect(
      appendQualification(
        hiring,
        'The projected cost for these new consultants remains undisclosed.',
      ),
    ).toBe(hiring);
    for (const other of [
      fee.replace('new', 'previous'),
      fee.replace('consultants', 'contractors'),
      fee.replace('.', ' until May.'),
    ])
      expect(appendQualification(body, other)).toContain(other);
  });

  it('separates stories with room to spare and keeps both merger views together', () => {
    const draft = cards();
    draft.content_type = 'news_roundup';
    draft.coverage_groups.push({ id: 2, subject: 'Business plans', kind: 'story' });
    draft.qualifications = [];
    const labels = [
      'Staff concerns',
      'Board response',
      'Performance dispute',
      'Merger options',
      'Merger conditions',
      'Project costs',
      'Consultant fees',
      'Deadlines',
    ];
    draft.topics = labels.map((label, i) => ({
      ...draft.topics[0]!,
      id: i + 1,
      label,
      coverage_group_id: i < 3 ? 1 : 2,
      text:
        label +
        ' are discussed in the announcement. ' +
        'Some further details were discussed. '.repeat(i === 1 ? 4 : 2),
    }));
    const result = assembleFactCards(
      draft,
      sourceBlocks('Original reporting and fuller context. '.repeat(180)),
    );
    expect(result.points).toHaveLength(5);
    expect(result.points.every((p) => !p.label.includes(','))).toBe(true);
    expect(
      result.points.some(
        (p) => p.body.includes('Merger options') && p.body.includes('Merger conditions'),
      ),
    ).toBe(true);
  });

  it('only accepts tentative merger language with supporting evidence', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.kind = 'attributed';
    draft.topics[0]!.text = 'One proposal would merge both companies under a single owner.';
    const evidence = sourceBlocks('Abi uzņēmumi ir jāapvieno. Sarunas turpinās.');
    expect(() => assembleFactCards(draft, evidence)).not.toThrow();
    expect(() => assembleFactCards(draft, sourceBlocks('Negotiations continue.'))).toThrow(
      /attribution/,
    );
    draft.topics[0]!.text = 'The merger will definitely happen.';
    expect(() => assembleFactCards(draft, evidence)).toThrow(/attribution/);
  });

  it('uses one clean heading for related cards even when both labels would fit', () => {
    const draft = cards();
    draft.qualifications = [];
    const labels = [
      'Staff concerns',
      'Government noninterference',
      'Government negotiations',
      'Next steps',
    ];
    draft.topics = labels.map((label, i) => ({
      ...draft.topics[0]!,
      id: i + 1,
      label,
      text:
        i === 0 || i === 3
          ? 'A longer item with enough relevant factual context.'
          : 'A short update.',
    }));
    const result = assembleFactCards(
      draft,
      sourceBlocks(draft.topics.map((t) => t.text).join(' ')),
    );
    expect(result.points.map((p) => p.label)).toEqual([labels[0], labels[1], labels[3]]);
  });
  const report =
    'Abi uzņēmumi ir jāapvieno. Līdzšinējais process kopumā izmaksāšot 3,1 miljonuiro. Tomēr arī jaunajai grupai piesaistīs konsultantu. Uzņēmums mērķus pārsniedzis. Izvērtējums jāiesniedz trīs mēnešu laikā.';
  it('distinguishes alternatives, aggregate amounts, contested results and deadlines', () => {
    const prepared = prepareFactSource(sourceBlocks(report));
    expect(prepared.totals).toEqual([{ id: 1, amount: '3.1 million' }]);
    expect(prepared.decisions.join(' ')).toMatch(
      /control the merged.*component fees.*consultants.*who criticized the results.*deadline/,
    );
  });

  it('does not turn unrelated figures in a lesson into business reporting', () => {
    const prepared = prepareFactSource(
      sourceBlocks('Overall, merge two arrays within three months of starting the course.'),
    );
    expect(prepared.decisions).toEqual([]);
  });

  it('distinguishes an anonymous proposal from a statement by an investor who declined comment', () => {
    const blocks = sourceBlocks(
      'Investora pārstāvji komentārus sniegt atteicās. Mēs vēlamies apvienot uzņēmumus.',
    );
    const draft = cards();
    draft.topics[0]!.text = 'Unnamed investors interested in LMT proposed merging the companies.';
    expect(() => assembleFactCards(draft, blocks)).toThrow(/investor who declined comment/);
    const earlier = sourceBlocks(
      'The investor proposed a merger last week. The investor declined to comment today.',
    );
    expect(() => assembleFactCards(draft, earlier)).not.toThrow();
    draft.topics[0]!.text = 'One proposal would merge the companies.';
    expect(() => assembleFactCards(draft, blocks)).not.toThrow();
    const split = sourceBlocks(
      'The investor declined to comment. ' +
        'context '.repeat(35) +
        'Either the state or we would control the merged company.',
    );
    draft.topics[0]!.evidence = [2];
    draft.topics[0]!.text = 'The state or a private investor would control the merged company.';
    expect(assembleFactCards(draft, split).points[0]?.body).toBe(
      'The state or the other party would control the merged company.',
    );
    draft.topics[0]!.text = 'The panel will discuss a merger, aiming for state or private control.';
    expect(assembleFactCards(draft, split).points[0]?.body).toBe(
      'The panel will discuss a merger. One proposal would give control to either the state or the other party.',
    );
    draft.topics[0]!.text = 'A deal would result in the state or Acme gaining control.';
    expect(assembleFactCards(draft, split).points[0]?.body).toContain(
      'the state or the other party gaining control',
    );
    draft.topics[0]!.text =
      'An unidentified investor proposed merging both firms, asserting that control should shift to the state or the other party.';
    expect(assembleFactCards(draft, split).points[0]?.body).toBe(
      'One proposal would merge both firms. Under that proposal, control should shift to the state or the other party.',
    );
    draft.topics[0]!.text =
      'An undisclosed investor proposed merging both firms, seeking government or investor control of the merged entity.';
    expect(assembleFactCards(draft, split).points[0]?.body).toBe(
      'One proposal would merge both firms, with either the state or the other party in control.',
    );
    draft.topics[0]!.text =
      'An unidentified investor stated that Alpha and Beta should merge and that either the state or the investor must gain control.';
    expect(assembleFactCards(draft, split).points[0]?.body).toBe(
      'One proposal would merge Alpha and Beta, with either the state or the other party in control.',
    );
    draft.topics[0]!.text = 'Investors will gain majority control.';
    expect(() => assembleFactCards(draft, split)).toThrow(/controlling investor/);
  });

  it('keeps related facts and jumps together without splicing headings', () => {
    const draft = cards();
    draft.qualifications = [];
    const sections = [
      [
        'Leadership changes',
        'Staff asked the prime minister why two executives lost their jobs and whether either of them could return to the board.',
      ],
      [
        'Leadership changes',
        'The owners cited weak financial performance while the company said it beat the targets its owners had set.',
      ],
      [
        'Merger proposal',
        'The companies could merge under one controlling owner. Negotiators are still considering the available options.',
      ],
      [
        'Consultant costs',
        'The previous process was expected to cost three million euros in total. The prime minister criticized the consulting bill.',
      ],
      [
        'Consultant costs',
        'The new working group will also use a consultant. It has not disclosed the fee.',
      ],
      [
        'Decision timeline',
        'The group must submit its analysis within three months. The prime minister wants a decision by next September.',
      ],
    ] as const;
    draft.topics = sections.map(([label, text], index) => ({
      id: index + 1,
      coverage_group_id: 1,
      label,
      text,
      kind: 'event',
      evidence: [1 + index * 4],
    }));
    const blocks = sourceBlocks(
      sections
        .map(([, text]) => text + ' ' + 'context '.repeat(160 - text.split(' ').length))
        .join(' '),
    );
    const result = assembleFactCards(draft, blocks, undefined, true);
    expect(result.points.map((p) => p.label)).toEqual([
      'Leadership changes',
      'Merger proposal',
      'Consultant costs',
      'Decision timeline',
    ]);
    expect(result.points[0]?.body).toContain('beat the targets');
    expect(result.points[2]?.body).toContain('not disclosed');
    expect(result.pointOffsets).toEqual([...result.pointOffsets!].sort((a, b) => a - b));
  });
  it.each([
    'Consultant costs totaling 3.1 million euros were criticized.',
    'Consultants were paid 3.1 million euros.',
    'Consultancy fees totaled 3.1 million euros.',
    'Consultancy fees totalled €3.1m.',
    'The administration paid the consultants €3,1 million.',
    'The government paid €3.1 million to consultants.',
    'The administration paid €3.1 million in consultancy fees.',
    'The consultant costs of 3.1 million euros were criticized.',
  ])('flags unsupported scope for repair: %s', (claim) => {
    const draft = cards();
    draft.topics[0]!.text = claim;
    expect(() => assembleFactCards(draft, sourceBlocks(report))).toThrow(
      /total for the whole process/,
    );
  });
  it('preserves the distinction between an estimate and an actual cost', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text = 'Previous project costs reached €3.1 million.';
    expect(assembleFactCards(draft, sourceBlocks(report)).points[0]?.body).toBe(
      'Previous project costs were estimated at €3.1 million.',
    );
    expect(
      assembleFactCards(draft, sourceBlocks('The whole project cost €3.1 million.')).points[0]
        ?.body,
    ).toBe(draft.topics[0]!.text);
  });
  it('does not assume criticized fees account for most of a project total', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The previous process is expected to cost 3.1 million euros in total, driven largely by consultant expenses.';
    expect(assembleFactCards(draft, sourceBlocks(report)).points[0]?.body).toBe(
      'The previous process is expected to cost 3.1 million euros in total.',
    );
  });
  it('separates criticism of fees from the forecast for the entire project', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The minister criticized previous consultant costs totaling 3.1 million euros.';
    expect(assembleFactCards(draft, sourceBlocks(report)).points[0]?.body).toBe(
      'The minister criticized previous consultant costs. The entire project was estimated to cost 3.1 million euros.',
    );
  });
  it('keeps a forecast when a compressed total sounds like a completed expense', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text = 'The buyout cost 3.1 million euros for the entire project.';
    expect(assembleFactCards(draft, sourceBlocks(report)).points[0]!.body).toContain(
      'cost an estimated 3.1 million euros',
    );
  });
  it('keeps the recommended topic but drops a guess about visuals', () => {
    const draft = cards();
    draft.reason =
      'Skim the ownership proposals and deadlines, but skip the repeated reaction shots.';
    expect(assembleFactCards(draft, sourceBlocks(source)).reason).toBe(
      'Skim the ownership proposals and deadlines.',
    );
  });
  it('retains the forecast for a total even when followed by a separate fee', () => {
    const draft = cards();
    draft.qualifications = [];
    draft.topics[0]!.text =
      'The project cost 3.1 million euros total, while the panel will hire consultants.';
    expect(assembleFactCards(draft, sourceBlocks(report)).points[0]!.body).toContain(
      'cost an estimated 3.1 million euros total,',
    );
  });
  it('keeps the correct total and a separate cost without matching a numeric suffix', () => {
    const draft = cards();
    draft.topics[0]!.text =
      'The whole process cost €3.1 million. Consultant fees for another deal were €13.1 million.';
    expect(assembleFactCards(draft, sourceBlocks(report)).points[0]!.body).toBe(
      draft.topics[0]!.text,
    );
    expect(prepareFactSource(sourceBlocks('The whole project cost £12 million.')).totals).toEqual([
      { id: 1, amount: '12 million' },
    ]);
    expect(
      prepareFactSource(sourceBlocks('Consulting fees alone cost £12 million.')).totals,
    ).toEqual([]);
  });
});
