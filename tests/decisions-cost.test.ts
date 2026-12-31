import { describe, expect, it } from 'vitest';
import { checkDecisions, decisionGaps, prepareDecisions } from '../src/summary/decisions.js';

const prior =
  'Valdība apsprieda izmaksas. Līdzšinējais process kopumā izmaksāšot 7,4 miljonus eiro.';
const fee = 'Jaunajai sarunu grupai piesaistīs konsultantu. Cik tas izmaksās, neatklāj.';
const draft = 'The mayor said the entire project is expected to cost €7.4 million in total.';

function evaluate(lines: string[], text = draft, evidence = [1], ids = [1, 2]) {
  const fragments = lines.map((line, index) => ({
    id: ids[index]!,
    text: line,
    start: 0,
    end: line.length,
    passage: 1,
  }));
  const prepared = prepareDecisions(fragments, lines.join(' '));
  const topic = { id: 1, evidence, text };
  const issues = checkDecisions(
    prepared,
    { reason: '', topics: [topic], qualifications: [] },
    (refs) =>
      fragments
        .filter((f) => refs.includes(f.id))
        .map((f) => f.text)
        .join(' '),
  );
  return { prepared, output: topic.text, issues };
}

describe('earlier process and new consultant costs', () => {
  it('distinguishes the cited total from a new undisclosed fee across adjacent captions', () => {
    const tail = ' The new consultant’s fee was not disclosed.';
    const { prepared, output, issues } = evaluate([prior, fee], draft + tail, [1, 2]);
    expect(issues).toEqual([]);
    expect(output).toBe(
      'The mayor said the earlier process is expected to cost €7.4 million in total.' + tail,
    );
    expect(prepared.decisions.join(' ')).toContain(
      'The earlier process is expected to cost 7.4 million euros in total.',
    );
    expect(decisionGaps(prepared, tail).join(' ')).toContain('total for the earlier process');
  });

  it('keeps an actual expense in the past and preserves a separate fee', () => {
    const source =
      'The entire earlier process cost £11 million. The new consultant’s fee is undisclosed.';
    const { output, issues } = evaluate(
      [source],
      'The whole project cost £11 million. Other fees cost £3 million.',
    );
    expect(issues).toEqual([]);
    expect(output).toBe('The earlier process cost £11 million. Other fees cost £3 million.');
  });

  it('guards citation, amount, phase, disclosure and continuity before changing scope', () => {
    expect(evaluate([prior, fee], draft, [2]).output).toBe(draft);
    const other = draft.replace('7.4', '17.4');
    expect(evaluate([prior, fee], other).output).toBe(other);
    expect(evaluate([prior.replace('Līdzšinējais ', ''), fee]).output).toBe(draft);
    expect(evaluate([prior, 'Jaunajai grupai piesaistīs konsultantu.']).output).toBe(draft);
    expect(evaluate([prior, fee], draft, [1], [1, 3]).output).toBe(draft);
    expect(evaluate([prior, 'In other news, ' + fee]).output).toBe(draft);
    expect(evaluate([prior, fee + ' The whole project cost €9 million.']).output).toBe(draft);
    const unrelated =
      'The entire earlier process was discussed. The whole project cost €7.4 million. The new consultant fee is undisclosed.';
    expect(evaluate([unrelated]).output).toBe(draft);
  });

  it('keeps a forecast when correcting an error about earlier consultant fees', () => {
    const source = 'Tika apspriesti konsultantu izdevumi. ' + prior;
    const { output } = evaluate(
      [source, fee],
      'She criticized past consultant fees totaling 7.4 million euros.',
    );
    expect(output).toBe(
      'She criticized past consultant fees. The earlier process was estimated to cost 7.4 million euros.',
    );
    expect(
      evaluate([source, fee], 'The consultant fees totaled €7.4 million.').issues,
    ).toHaveLength(1);
  });
});
