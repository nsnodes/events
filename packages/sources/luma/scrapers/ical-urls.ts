import { chromium, Browser, BrowserContext, Page } from 'playwright';
import fs from 'fs';
import path from 'path';

/**
 * Luma iCal URL Scraper
 *
 * Purpose: Extract iCal subscription URLs for any Luma entity (cities, user handles, etc.)
 * Frequency: Weekly (to detect if iCal endpoints change)
 *
 * Note: This scraper works generically for any Luma page with the same layout:
 *   - Cities: luma.com/amsterdam
 *   - User handles: luma.com/ns
 *   - Any other entity with an RSS/iCal subscribe button
 *
 * Extraction tiers (first wins):
 *   1. Pre-known calendarId (handles.json) - URL constructed directly
 *   2. Plain HTTP fetch of luma.com/{slug} - Luma embeds the page's calendar
 *      api_id in the static HTML (app-argument meta + pageData JSON), so no
 *      browser is needed. Added Nov 2026 after the subscribe-button modal
 *      path broke.
 *   3. Playwright - click the subscribe button and read the modal (fallback)
 *
 * Usage:
 *   import { scrapeIcalUrls, getIcalUrls } from './scrapers/ical-urls.js'
 *
 *   // Scrape iCal URLs for any entities (cities, handles, etc.)
 *   const urls = await scrapeIcalUrls(entities)
 *
 *   // Load existing iCal URLs
 *   const urls = getIcalUrls()
 */

const DATA_DIR = path.join(process.cwd(), 'packages/sources/luma/data');
const ICAL_URLS_FILE = path.join(DATA_DIR, 'ical-urls.json');
const ICAL_FULL_FILE = path.join(DATA_DIR, 'cities-with-ical.json');

const CONCURRENT_BROWSERS = 3;
const RETRY_ATTEMPTS = 2;
const HTTP_TIMEOUT_MS = 15000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

interface Entity {
  slug: string;
  calendarId?: string;  // Pre-known calendar ID (for user pages)
  [key: string]: any;
}

interface EntityWithIcal extends Entity {
  icalUrl: string | null;
  error?: string;
}

interface IcalUrlsData {
  timestamp: string;
  totalEntities: number;
  withIcalUrl: number;
  withoutIcalUrl: number;
  entities: EntityWithIcal[];
}

interface IcalFullData extends IcalUrlsData {
  entityType: string;
}

interface ScrapeOptions {
  headless?: boolean;
  concurrency?: number;
}

interface UrlMap {
  [slug: string]: string;
}

interface IcalComparison {
  hasChanges: boolean;
  changed: Array<{ slug: string; oldUrl: string; newUrl: string }>;
  added: Array<{ slug: string; url: string }>;
  removed: Array<{ slug: string; url: string }>;
  summary: {
    totalBefore: number;
    totalAfter: number;
    changed: number;
    added: number;
    removed: number;
  };
}

/**
 * Scrape iCal URLs for any Luma entities (cities, handles, etc.)
 * Works generically for any entity with a slug that maps to luma.com/{slug}
 *
 * @param entities - Array of entity objects with { slug, ... } structure
 * @param options - Configuration options
 * @returns iCal URL data
 */
export async function scrapeIcalUrls(entities: Entity[], options: ScrapeOptions = {}): Promise<IcalUrlsData> {
  const { headless = true, concurrency = CONCURRENT_BROWSERS } = options;

  const results: EntityWithIcal[] = [];

  // Separate entities with pre-known calendar IDs from those that need scraping
  const entitiesWithKnownIds = entities.filter(e => e.calendarId);
  const entitiesToScrape = entities.filter(e => !e.calendarId);

  // Handle entities with pre-known calendar IDs (no scraping needed)
  for (const entity of entitiesWithKnownIds) {
    const icalUrl = `http://api2.luma.com/ics/get?entity=calendar&id=${entity.calendarId}`;
    results.push({ ...entity, icalUrl });
  }

  // Try plain HTTP extraction next: Luma embeds the page's calendar api_id in
  // the static HTML, so most entities resolve without launching a browser
  const httpFailed: Entity[] = [];
  for (const entity of entitiesToScrape) {
    const icalUrl = await extractIcalUrlViaHttp(entity);
    if (icalUrl) {
      results.push({ ...entity, icalUrl });
    } else {
      httpFailed.push(entity);
    }
  }

  // Browser fallback for entities whose page didn't yield an embedded calendar ID
  if (httpFailed.length > 0) {
    let browser: Browser | null = null;
    try {
      browser = await chromium.launch({ headless });
    } catch (error) {
      // Browser unavailable - record failures and let saveIcalUrls preserve
      // existing URLs rather than crashing the whole run
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`⚠️  Playwright fallback unavailable (${reason}) for: ${httpFailed.map(e => e.slug).join(', ')}`);
    }

    if (browser) {
      try {
        // Process entities in batches
        for (let i = 0; i < httpFailed.length; i += concurrency) {
          const batch = httpFailed.slice(i, i + concurrency);
          const batchPromises = batch.map(entity => processEntity(browser as Browser, entity));
          const batchResults = await Promise.allSettled(batchPromises);

          batchResults.forEach((result, idx) => {
            if (result.status === 'fulfilled') {
              results.push(result.value);
            } else {
              results.push({
                ...batch[idx],
                icalUrl: null,
                error: result.reason.message
              });
            }
          });
        }
      } finally {
        await browser.close();
      }
    } else {
      httpFailed.forEach(entity => results.push({ ...entity, icalUrl: null }));
    }
  }

  const output: IcalUrlsData = {
    timestamp: new Date().toISOString(),
    totalEntities: entities.length,
    withIcalUrl: results.filter(r => r.icalUrl).length,
    withoutIcalUrl: results.filter(r => !r.icalUrl).length,
    entities: results
  };

  return output;
}

/**
 * Extract the calendar API id from a Luma page's static HTML
 * Luma embeds the page's own calendar id twice: as an app-argument meta
 * (luma://calendar/cal-...) and in the serialized pageData JSON
 * ("api_id":"cal-..."). Tag ids are "tag-"-prefixed, so they never match.
 * @private
 */
function extractCalendarIdFromHtml(html: string): string | null {
  const appArgument = html.match(/luma:\/\/calendar\/(cal-[A-Za-z0-9_-]+)/);
  if (appArgument) return appArgument[1];

  const apiId = html.match(/"api_id":"(cal-[A-Za-z0-9_-]+)"/);
  return apiId ? apiId[1] : null;
}

/**
 * Fetch luma.com/{slug} over plain HTTP and derive the iCal URL from the
 * embedded calendar id - no browser needed
 * @private
 */
async function extractIcalUrlViaHttp(entity: Entity, attempt: number = 1): Promise<string | null> {
  try {
    const response = await fetch(`https://luma.com/${entity.slug}`, {
      headers: { 'user-agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    if (!response.ok) {
      // Page gone (e.g. deleted/renamed calendar) - nothing to extract
      return null;
    }
    const calendarId = extractCalendarIdFromHtml(await response.text());
    if (!calendarId) return null;
    return `http://api2.luma.com/ics/get?entity=calendar&id=${calendarId}`;
  } catch {
    if (attempt < RETRY_ATTEMPTS) {
      return await extractIcalUrlViaHttp(entity, attempt + 1);
    }
    return null;
  }
}

/**
 * Process a single entity (city, handle, etc.) to extract iCal URL
 * Works for any luma.com/{slug} page with the same layout
 * @private
 */
async function processEntity(browser: Browser, entity: Entity, attempt: number = 1): Promise<EntityWithIcal> {
  const context: BrowserContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
  });

  const page: Page = await context.newPage();

  try {
    await page.goto(`https://luma.com/${entity.slug}`, {
      waitUntil: 'domcontentloaded',
      timeout: 15000
    });

    await page.waitForTimeout(1500);

    const icalUrl = await findAndExtractIcal(page);

    await context.close();

    if (icalUrl) {
      return { ...entity, icalUrl };
    } else if (attempt < RETRY_ATTEMPTS) {
      return await processEntity(browser, entity, attempt + 1);
    } else {
      return { ...entity, icalUrl: null };
    }

  } catch (error) {
    await context.close();

    if (attempt < RETRY_ATTEMPTS) {
      return await processEntity(browser, entity, attempt + 1);
    }

    throw error;
  }
}

/**
 * Find subscribe button and extract iCal URL from modal
 * @private
 */
async function findAndExtractIcal(page: Page): Promise<string | null> {
  try {
    // Click the "Add iCal Subscription" button (new Luma UI as of late 2025)
    const clicked = await page.evaluate(() => {
      // Primary method: Look for button with aria-label
      const icalButton = document.querySelector('button[aria-label="Add iCal Subscription"]');
      if (icalButton) {
        (icalButton as HTMLButtonElement).click();
        return true;
      }

      // Fallback: Look for RSS icon with specific SVG pattern (old UI)
      const svgs = Array.from(document.querySelectorAll('svg'));

      for (const svg of svgs) {
        const paths = Array.from(svg.querySelectorAll('path'));
        const circles = Array.from(svg.querySelectorAll('circle'));

        const hasRssPath = paths.some(p => {
          const d = p.getAttribute('d');
          return d && (d.includes('M4 11a9') || d.includes('M4 4a16'));
        });

        const hasRssCircle = circles.some(c => {
          return c.getAttribute('cx') === '5' && c.getAttribute('cy') === '19';
        });

        if (hasRssPath && hasRssCircle) {
          const button = svg.closest('button');
          if (button) {
            (button as HTMLButtonElement).click();
            return true;
          }
        }
      }

      // Fallback: Find button with SVG near "Events" heading
      const headings = Array.from(document.querySelectorAll('h2, h3'));
      const eventsHeading = headings.find(h => h.textContent?.trim() === 'Events');

      if (eventsHeading) {
        const section = eventsHeading.closest('section, div');
        const buttons = section?.querySelectorAll('button svg');
        if (buttons && buttons.length > 0) {
          const iconButtons = Array.from(buttons).map(svg => svg.closest('button')).filter((btn): btn is HTMLButtonElement => Boolean(btn));
          for (const btn of iconButtons) {
            const svg = btn.querySelector('svg');
            if (svg && svg.querySelectorAll('path, circle').length >= 2) {
              btn.click();
              return true;
            }
          }
        }
      }

      return false;
    });

    if (!clicked) return null;

    await page.waitForTimeout(1000);

    // Extract iCal URL from modal
    return await page.evaluate(() => {
      // Look for Luma's modal classes (new UI uses lux-modal, lux-overlay)
      const modals = document.querySelectorAll('[class*="lux-modal"], [class*="modal"], [role="dialog"], [class*="popup"]');
      if (modals.length === 0) return null;

      const modal = modals[modals.length - 1];
      const urls: string[] = [];

      // Collect all URLs from links
      modal.querySelectorAll('a[href]').forEach(link => {
        const href = link.getAttribute('href');
        if (href) urls.push(href);
      });

      modal.querySelectorAll('[data-clipboard-text]').forEach(el => {
        const data = el.getAttribute('data-clipboard-text');
        if (data) urls.push(data);
      });

      const modalHtml = modal.innerHTML;
      const matches = modalHtml.match(/(?:https?|webcal):\/\/[^\s"'<>]+/gi);
      if (matches) urls.push(...matches);

      // Extract API URL - check webcal links first (most direct)
      for (const url of urls) {
        // Direct webcal:// link to api2.luma.com
        if (url.startsWith('webcal://') && url.includes('api2.luma.com/ics/get')) {
          return 'http://' + url.substring(9);
        }

        // Direct http/https api2.luma.com link
        if (url.includes('api2.luma.com/ics/get') && url.startsWith('http')) {
          return url;
        }
      }

      // Decode from Google Calendar wrapper (cid= parameter)
      for (const url of urls) {
        if (url.includes('cid=')) {
          const match = url.match(/cid=([^&]+)/);
          if (match) {
            const decoded = decodeURIComponent(match[1]);
            if (decoded.includes('api2.luma.com/ics/get')) {
              return decoded.replace('webcal://', 'http://');
            }
          }
        }

        // Decode from Outlook wrapper (url= parameter)
        if (url.includes('url=')) {
          const match = url.match(/url=([^&]+)/);
          if (match) {
            const decoded = decodeURIComponent(match[1]);
            if (decoded.includes('api2.luma.com/ics/get')) {
              return decoded.replace('webcal://', 'http://');
            }
          }
        }
      }

      return null;
    });

  } catch (error) {
    return null;
  }
}

/**
 * Save iCal URLs to disk
 * Preserves existing URLs when scraping fails (returns null) to prevent data loss
 *
 * @param icalData - iCal URL data with entities array
 * @param entityType - Type of entities ('cities' or 'handles')
 */
export function saveIcalUrls(icalData: IcalUrlsData, entityType: string = 'cities'): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  // Load existing URLs to preserve them if scraping fails
  let existingUrls: UrlMap = {};
  if (fs.existsSync(ICAL_URLS_FILE)) {
    try {
      existingUrls = JSON.parse(fs.readFileSync(ICAL_URLS_FILE, 'utf8'));
    } catch {
      // File exists but is invalid, start fresh
    }
  }

  // Build new URL mapping, preserving existing URLs when scraping returns null
  const urlMap: UrlMap = {};
  const preserved: string[] = [];
  const lost: string[] = [];

  icalData.entities.forEach(entity => {
    if (entity.icalUrl) {
      // Scraping succeeded, use new URL
      urlMap[entity.slug] = entity.icalUrl;
    } else if (existingUrls[entity.slug]) {
      // Scraping failed but we have an existing URL - preserve it
      urlMap[entity.slug] = existingUrls[entity.slug];
      preserved.push(entity.slug);
    } else {
      // No URL from scraping and no existing URL
      lost.push(entity.slug);
    }
  });

  // Log warnings about preserved and lost URLs
  if (preserved.length > 0) {
    console.warn(`⚠️  Preserved ${preserved.length} existing iCal URLs (scraping failed): ${preserved.join(', ')}`);
  }
  if (lost.length > 0) {
    console.warn(`❌ No iCal URLs for: ${lost.join(', ')}`);
  }

  // Save full data with entity type metadata
  const fullData: IcalFullData = {
    ...icalData,
    entityType
  };
  fs.writeFileSync(ICAL_FULL_FILE, JSON.stringify(fullData, null, 2));

  // Save URL mapping
  fs.writeFileSync(ICAL_URLS_FILE, JSON.stringify(urlMap, null, 2));
}

/**
 * Load iCal URLs from disk
 * @returns Slug to URL mapping
 */
export function getIcalUrls(): UrlMap {
  if (!fs.existsSync(ICAL_URLS_FILE)) {
    throw new Error('iCal URLs not found. Run scrapeIcalUrls() first.');
  }
  return JSON.parse(fs.readFileSync(ICAL_URLS_FILE, 'utf8'));
}

/**
 * Load full iCal data with metadata
 * @returns Full iCal data including entityType
 */
export function getIcalData(): IcalFullData {
  if (!fs.existsSync(ICAL_FULL_FILE)) {
    throw new Error('iCal data not found. Run scrapeIcalUrls() first.');
  }
  return JSON.parse(fs.readFileSync(ICAL_FULL_FILE, 'utf8'));
}

/**
 * Compare old and new iCal URLs to detect changes
 * @param oldUrls - Previous URL mapping
 * @param newUrls - New URL mapping (can be IcalUrlsData or UrlMap)
 * @returns Diff with changed URLs
 */
export function compareIcalUrls(oldUrls: UrlMap, newUrls: IcalUrlsData | UrlMap): IcalComparison {
  // Handle both formats: convert IcalUrlsData to UrlMap if needed
  const newUrlMap: UrlMap = 'entities' in newUrls
    ? Object.fromEntries(newUrls.entities.filter(e => e.icalUrl).map(e => [e.slug, e.icalUrl!]))
    : newUrls;

  const changed: Array<{ slug: string; oldUrl: string; newUrl: string }> = [];
  const added: Array<{ slug: string; url: string }> = [];
  const removed: Array<{ slug: string; url: string }> = [];

  // Check for changes and additions
  for (const [slug, newUrl] of Object.entries(newUrlMap)) {
    if (!oldUrls[slug]) {
      added.push({ slug, url: newUrl });
    } else if (oldUrls[slug] !== newUrl) {
      changed.push({
        slug,
        oldUrl: oldUrls[slug],
        newUrl: newUrl
      });
    }
  }

  // Check for removals
  for (const slug of Object.keys(oldUrls)) {
    if (!newUrlMap[slug]) {
      removed.push({ slug, url: oldUrls[slug] });
    }
  }

  return {
    hasChanges: changed.length > 0 || added.length > 0 || removed.length > 0,
    changed,
    added,
    removed,
    summary: {
      totalBefore: Object.keys(oldUrls).length,
      totalAfter: Object.keys(newUrlMap).length,
      changed: changed.length,
      added: added.length,
      removed: removed.length
    }
  };
}
