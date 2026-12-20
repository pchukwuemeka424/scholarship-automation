import { describe, expect, it } from 'vitest';
import {
  parseExternalProfileUrl,
  parseGoogleScholarHtml,
  parseResearchGateHtml,
  researchGateSlugToName,
} from '../../src/modules/research/profile-import';

describe('parseExternalProfileUrl', () => {
  it('accepts Google Scholar profile URLs across regional domains', () => {
    expect(parseExternalProfileUrl('https://scholar.google.co.uk/citations?user=AbC123_xyz&hl=en')).toEqual({
      provider: 'google_scholar',
      scholarUserId: 'AbC123_xyz',
      normalisedUrl: 'https://scholar.google.com/citations?user=AbC123_xyz&hl=en',
    });
  });

  it('accepts ResearchGate profile URLs', () => {
    expect(parseExternalProfileUrl('https://www.researchgate.net/profile/Amara-Okafor-2/publications')).toEqual({
      provider: 'researchgate',
      researchGateSlug: 'Amara-Okafor-2',
      normalisedUrl: 'https://www.researchgate.net/profile/Amara-Okafor-2',
    });
    expect(researchGateSlugToName('Amara-Okafor-2')).toBe('Amara Okafor');
  });

  it('rejects unsupported or incomplete URLs', () => {
    expect(parseExternalProfileUrl('https://scholar.google.com/citations')).toBeNull();
    expect(parseExternalProfileUrl('https://example.org/profile/someone')).toBeNull();
    expect(parseExternalProfileUrl('not-a-url')).toBeNull();
  });
});

describe('parseGoogleScholarHtml', () => {
  it('extracts author, metrics, papers and citation counts', () => {
    const html = `
      <div id="gsc_prf_in">Amara Okafor</div>
      <div class="gsc_prf_il">University of Ibadan</div>
      <table>
        <tr><td class="gsc_rsb_std">1,245</td><td class="gsc_rsb_std">800</td></tr>
        <tr><td class="gsc_rsb_std">14</td><td class="gsc_rsb_std">10</td></tr>
        <tr><td class="gsc_rsb_std">19</td><td class="gsc_rsb_std">12</td></tr>
      </table>
      <tr class="gsc_a_tr">
        <td class="gsc_a_t">
          <a href="/citations?view_op=view_citation&amp;citation_for_view=1" class="gsc_a_at">Machine learning for flood forecasting</a>
          <div class="gs_gray">A Okafor, K Bello</div>
          <div class="gs_gray">Journal of Hydrology 612, 128-140, 2023</div>
        </td>
        <td class="gsc_a_c"><a class="gsc_a_ac gs_ibl">42</a></td>
        <td class="gsc_a_y"><span class="gsc_a_h gsc_a_hc gs_ibl">2023</span></td>
      </tr>
    `;
    const res = parseGoogleScholarHtml(html);
    expect(res.authorName).toBe('Amara Okafor');
    expect(res.affiliation).toBe('University of Ibadan');
    expect(res.metrics).toEqual({ totalCitations: 1245, hIndex: 14, i10Index: 19 });
    expect(res.papers).toHaveLength(1);
    expect(res.papers[0]).toMatchObject({
      title: 'Machine learning for flood forecasting',
      authors: ['A Okafor', 'K Bello'],
      venue: 'Journal of Hydrology 612, 128-140',
      venueType: 'journal',
      publicationDate: '2023',
      citationCount: 42,
      url: 'https://scholar.google.com/citations?view_op=view_citation&citation_for_view=1',
    });
  });
});

describe('parseResearchGateHtml', () => {
  it('extracts JSON-LD Person and ScholarlyArticle records', () => {
    const html = `
      <script type="application/ld+json">
        [
          { "@type": "Person", "name": "Amara Okafor", "affiliation": { "name": "University of Ibadan" } },
          {
            "@type": "ScholarlyArticle",
            "name": "Hydrological modelling in West Africa",
            "author": [{ "name": "Amara Okafor" }],
            "isPartOf": { "name": "Journal of Hydrology" },
            "datePublished": "2022-05-01",
            "sameAs": "https://doi.org/10.1016/j.jhydrol.2022.128140",
            "url": "https://www.researchgate.net/publication/123"
          }
        ]
      </script>
      <div>215 Citations</div>
      <div>h-index: 8</div>
    `;
    const res = parseResearchGateHtml(html);
    expect(res.authorName).toBe('Amara Okafor');
    expect(res.metrics).toEqual({ totalCitations: 215, hIndex: 8 });
    expect(res.papers).toHaveLength(1);
    expect(res.papers[0]).toMatchObject({
      title: 'Hydrological modelling in West Africa',
      doi: '10.1016/j.jhydrol.2022.128140',
      publicationDate: '2022',
      venueType: 'journal',
    });
  });
});
