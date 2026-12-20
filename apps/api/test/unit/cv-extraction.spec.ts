import { describe, expect, it } from 'vitest';
import { heuristicExtract, parseCitation } from '../../src/modules/cv/heuristic-extractor';
import { inferDegreeLevel, isValidPartialDate, normaliseDate, normaliseDoi, parseGpa, supportedByText, squash } from '../../src/modules/cv/normaliser';

describe('normaliseDate', () => {
  it.each([
    ['2021-09', '2021-09'],
    ['Sept 2019', '2019-09'],
    ['09/2018', '2018-09'],
    ['2015', '2015'],
    ['Present', null],
    ['', null],
  ])('%s -> %s', (raw, out) => expect(normaliseDate(raw)).toBe(out));

  it('rejects implausible dates', () => {
    expect(isValidPartialDate('1890')).toBe(false);
    expect(isValidPartialDate('2020-13')).toBe(false);
    expect(isValidPartialDate('2020-06')).toBe(true);
  });
});

describe('field normalisers', () => {
  it('parses GPA with scale', () => {
    expect(parseGpa('3.7/4.0')).toMatchObject({ value: 3.7, scale: 4 });
  });
  it('infers degree levels', () => {
    expect(inferDegreeLevel('MSc Hydrology')).toBe('masters');
    expect(inferDegreeLevel('PhD in Physics')).toBe('phd');
    expect(inferDegreeLevel('BSc Civil Engineering')).toBe('undergraduate');
  });
  it('normalises DOIs from URLs', () => {
    expect(normaliseDoi('https://doi.org/10.1016/J.JHYDROL.2022.128140')).toBe('10.1016/j.jhydrol.2022.128140');
  });
  it('checks that extracted excerpts actually occur in the CV text', () => {
    const cv = squash('Research Assistant at the Flood Forecasting Lab, University of Ibadan');
    expect(supportedByText(cv, 'Flood Forecasting Lab')).toBe(true);
    expect(supportedByText(cv, 'Nobel Prize in Physics')).toBe(false);
  });
});

describe('parseCitation', () => {
  it('parses APA-style references', () => {
    expect(parseCitation('Okafor A., Bello K. (2023). Machine learning for flood forecasting in West Africa. Journal of Hydrology, 612, 128-140.')).toEqual({
      title: 'Machine learning for flood forecasting in West Africa',
      authors: ['Okafor A.', 'Bello K.'],
      venue: 'Journal of Hydrology',
    });
  });
  it('keeps question marks inside titles', () => {
    expect(parseCitation('Smith, J., & Doe, R. (2021). Deep learning? A review. Nature Methods, 18(2), 1-10.').title).toBe('Deep learning? A review');
  });
  it('falls back to the whole line instead of guessing', () => {
    expect(parseCitation('An unstructured publication line without a year')).toEqual({ title: 'An unstructured publication line without a year', authors: [], venue: null });
  });
});

describe('heuristicExtract', () => {
  const text = [
    'Amara Okafor',
    'amara.okafor@example.org',
    'EDUCATION',
    'MSc Hydrology, University of Ibadan, 2021 - 2023',
    'Distinction',
    '',
    'RESEARCH EXPERIENCE',
    'Research Assistant, Flood Forecasting Lab, University of Ibadan, 2021 - Present. Built hydrological models for the Niger basin.',
    '',
    'PUBLICATIONS',
    'Okafor A., Bello K. (2023). Machine learning for flood forecasting in West Africa. Journal of Hydrology, 612, 128-140.',
  ].join('\n');
  const at = (h: string) => text.indexOf(h);
  const sections = [
    { key: 'education', heading: 'EDUCATION', start: at('EDUCATION'), end: at('RESEARCH EXPERIENCE') },
    { key: 'research', heading: 'RESEARCH EXPERIENCE', start: at('RESEARCH EXPERIENCE'), end: at('PUBLICATIONS') },
    { key: 'publications', heading: 'PUBLICATIONS', start: at('PUBLICATIONS'), end: text.length },
  ];
  const ex = heuristicExtract(text, sections);

  it('extracts contact details only when present', () => {
    expect(ex.personal.email).toMatchObject({ value: 'amara.okafor@example.org' });
    expect((ex.personal.nationality as { value?: unknown } | null)?.value ?? null).toBeNull();
  });
  it('splits single-line research entries into role, title, institution and duties', () => {
    expect(ex.researchExperience[0]).toMatchObject({
      role: 'Research Assistant',
      title: 'Flood Forecasting Lab',
      institution: 'University of Ibadan',
      responsibilities: ['Built hydrological models for the Niger basin.'],
    });
  });
  it('extracts structured publications', () => {
    expect(ex.publications[0]).toMatchObject({ title: 'Machine learning for flood forecasting in West Africa', venue: 'Journal of Hydrology', publicationDate: '2023' });
  });
  it('marks heuristic output as low confidence', () => {
    expect(ex.education[0].confidence).toBeLessThan(0.6);
  });
});
