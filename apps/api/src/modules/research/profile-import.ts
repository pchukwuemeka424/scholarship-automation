import { decodeEntities } from '../../common/untrusted';
import { normaliseDoi } from '../cv/normaliser';

export type ExternalProfileProvider = 'google_scholar' | 'researchgate';

export interface ParsedExternalProfileUrl {
  provider: ExternalProfileProvider;
  normalisedUrl: string;
  scholarUserId?: string;
  researchGateSlug?: string;
}

export interface ExtractedPaper {
  title: string;
  authors: string[];
  venue?: string;
  venueType: 'journal' | 'conference' | 'preprint' | 'other';
  publicationDate?: string;
  doi?: string;
  url?: string;
  citationCount?: number;
}

export interface ExtractedProfileMetrics {
  totalCitations?: number;
  hIndex?: number;
  i10Index?: number;
}

export interface ExtractedExternalProfile {
  authorName?: string;
  affiliation?: string;
  metrics: ExtractedProfileMetrics;
  papers: ExtractedPaper[];
}

export function parseExternalProfileUrl(raw: string): ParsedExternalProfileUrl | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  const host = u.hostname.toLowerCase();

  if (/^scholar\.google\.[a-z.]+$/.test(host)) {
    const user = u.searchParams.get('user')?.trim();
    if (!user || !/^[A-Za-z0-9_-]{6,32}$/.test(user)) return null;
    return {
      provider: 'google_scholar',
      scholarUserId: user,
      normalisedUrl: `https://scholar.google.com/citations?user=${encodeURIComponent(user)}&hl=en`,
    };
  }

  if (host === 'researchgate.net' || host === 'www.researchgate.net') {
    const m = u.pathname.match(/^\/profile\/([^/?#]+)/i);
    if (!m?.[1]) return null;
    const slug = decodeURIComponent(m[1]).replace(/\/+$/, '');
    return {
      provider: 'researchgate',
      researchGateSlug: slug,
      normalisedUrl: `https://www.researchgate.net/profile/${encodeURIComponent(slug)}`,
    };
  }

  return null;
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function inferVenueType(venue?: string): ExtractedPaper['venueType'] {
  if (!venue) return 'other';
  if (/\b(arxiv|biorxiv|medrxiv|ssrn|preprint)\b/i.test(venue)) return 'preprint';
  if (/\b(proceedings|conference|symposium|workshop|icml|neurips|cvpr|acl|emnlp|ieee\s+int|acm\s+sig)\b/i.test(venue)) return 'conference';
  if (/\b(journal|transactions|letters|review|nature|science|lancet|plos|bmc|springer|elsevier)\b/i.test(venue)) return 'journal';
  return 'other';
}

export function parseGoogleScholarHtml(html: string): ExtractedExternalProfile {
  const authorName = html.match(/id="gsc_prf_in"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
  const affiliation = html.match(/class="gsc_prf_il"[^>]*>([\s\S]*?)<\/div>/i)?.[1];

  const metrics: ExtractedProfileMetrics = {};
  const metricCells = [...html.matchAll(/<td class="gsc_rsb_std"[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => Number(stripTags(m[1]).replace(/,/g, '')));
  // Google Scholar table has 2 columns (All, Since YYYY) x 3 rows (Citations, h-index, i10-index)
  if (metricCells.length >= 1 && Number.isFinite(metricCells[0])) metrics.totalCitations = metricCells[0];
  if (metricCells.length >= 3 && Number.isFinite(metricCells[2])) metrics.hIndex = metricCells[2];
  if (metricCells.length >= 5 && Number.isFinite(metricCells[4])) metrics.i10Index = metricCells[4];

  const papers: ExtractedPaper[] = [];
  const rows = html.matchAll(/<tr class="gsc_a_tr"[^>]*>([\s\S]*?)<\/tr>/gi);
  for (const row of rows) {
    const block = row[1];
    const titleMatch = block.match(/<a[^>]*class="gsc_a_at"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i)
      ?? block.match(/<a[^>]*href="([^"]*)"[^>]*class="gsc_a_at"[^>]*>([\s\S]*?)<\/a>/i)
      ?? block.match(/<a[^>]*class="gsc_a_at"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleMatch) continue;
    const href = titleMatch.length === 3 ? decodeEntities(titleMatch[1]) : undefined;
    const title = stripTags(titleMatch.length === 3 ? titleMatch[2] : titleMatch[1]);
    if (!title) continue;

    const grays = [...block.matchAll(/<div class="gs_gray"[^>]*>([\s\S]*?)<\/div>/gi)].map((m) => stripTags(m[1]));
    const authors = (grays[0] ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter((a) => a && a !== '...');
    const rawVenue = grays[1]?.replace(/,?\s*\b(19|20)\d{2}\b\s*$/, '').trim() || undefined;

    const citeMatch = block.match(/class="gsc_a_ac[^"]*"[^>]*>([\s\S]*?)<\//i);
    const citeNum = citeMatch ? Number(stripTags(citeMatch[1]).replace(/,/g, '').replace(/\*$/, '')) : NaN;
    const citationCount = Number.isFinite(citeNum) && citeNum >= 0 && stripTags(citeMatch?.[1] ?? '') !== '' ? citeNum : undefined;

    const yearMatch = block.match(/class="gsc_a_h[^"]*"[^>]*>([\s\S]*?)<\//i);
    const yearStr = yearMatch ? stripTags(yearMatch[1]) : '';
    const publicationDate = /^(19|20)\d{2}$/.test(yearStr) ? yearStr : undefined;

    const url = href ? (href.startsWith('http') ? href : `https://scholar.google.com${href}`) : undefined;
    papers.push({
      title,
      authors,
      venue: rawVenue,
      venueType: inferVenueType(rawVenue),
      publicationDate,
      url,
      citationCount,
    });
  }

  return {
    authorName: authorName ? stripTags(authorName) : undefined,
    affiliation: affiliation ? stripTags(affiliation) : undefined,
    metrics,
    papers,
  };
}

export function parseResearchGateHtml(html: string): ExtractedExternalProfile {
  const papers: ExtractedPaper[] = [];
  const metrics: ExtractedProfileMetrics = {};
  let authorName: string | undefined;
  let affiliation: string | undefined;

  // 1. Parse JSON-LD blocks (ResearchGate embeds Person & ScholarlyArticle / ItemList when accessible)
  const ldBlocks = html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of ldBlocks) {
    try {
      const parsed = JSON.parse(m[1]);
      const items = Array.isArray(parsed) ? parsed : parsed['@graph'] ? parsed['@graph'] : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item['@type'] === 'Person') {
          if (typeof item.name === 'string') authorName ??= item.name.trim();
          if (item.affiliation?.name) affiliation ??= String(item.affiliation.name).trim();
        }
        if (item['@type'] === 'ScholarlyArticle' || item['@type'] === 'Article') {
          const title = typeof item.name === 'string' ? item.name.trim() : typeof item.headline === 'string' ? item.headline.trim() : '';
          if (!title) continue;
          const rawAuthors = Array.isArray(item.author) ? item.author : item.author ? [item.author] : [];
          const authors = rawAuthors.map((a: unknown) => (typeof a === 'string' ? a : (a as { name?: string })?.name ?? '')).filter(Boolean);
          const venue = typeof item.isPartOf?.name === 'string' ? item.isPartOf.name : undefined;
          const doi = normaliseDoi(typeof item.sameAs === 'string' ? item.sameAs : typeof item.identifier === 'string' ? item.identifier : undefined) ?? undefined;
          const year = typeof item.datePublished === 'string' ? item.datePublished.match(/\b(19|20)\d{2}\b/)?.[0] : undefined;
          papers.push({
            title,
            authors,
            venue,
            venueType: inferVenueType(venue),
            publicationDate: year,
            doi,
            url: typeof item.url === 'string' ? item.url : undefined,
          });
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  // 2. Fallback: extract citation count & h-index from visible stats if present
  const citesMatch = html.match(/(\d[\d,]*)\s*(?:Citations|citations)/);
  if (citesMatch) metrics.totalCitations = Number(citesMatch[1].replace(/,/g, ''));
  const hMatch = html.match(/h-index[^0-9]{0,20}(\d+)/i);
  if (hMatch) metrics.hIndex = Number(hMatch[1]);

  return { authorName, affiliation, metrics, papers };
}

export function researchGateSlugToName(slug: string): string {
  return slug
    .replace(/-\d+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
