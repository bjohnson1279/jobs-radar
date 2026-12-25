import { setTimeout as sleep } from 'node:timers/promises';
import axios, { type AxiosRequestConfig } from 'axios';
import { sourceDate } from '../domain/dates.ts';
import type { JobPosting, WorkdayBoard } from '../domain/types.ts';
import { matchesTitle } from '../domain/filters.ts';
import { settings } from '../config/loader.ts';
import { companyBonusFor, scoreJob } from '../domain/scoring.ts';
import { parseLocation } from '../domain/location.ts';
import { extractAshbyCompensation } from '../presentation/output.ts';

const http = axios.create({ timeout: 15_000 });

export type ReportFailure = (reason: string) => void;
const ignoreFailure: ReportFailure = () => {};

export function describeFailure(error: any): string {
    const status = error?.response?.status;
    if (status === 404) return 'Board not found (HTTP 404). Check its name in the configuration.';
    if (status) return `HTTP ${status}`;
    if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT') return 'Timed out';
    if (error?.isAxiosError) return `Connection failed${error.code ? ` (${error.code})` : ''}`;
    return 'Unexpected response';
}

const RETRY_DELAYS_MS = [1_000, 3_000];
const MAX_RETRY_AFTER_MS = 15_000;

// Retry outages and rate limits. Other failures, such as a wrong board name, will not fix themselves.
async function withRetry<T>(request: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await request();
        } catch (error: any) {
            const status = error?.response?.status;
            const transient = status ? status === 429 || status >= 500 : Boolean(error?.isAxiosError);
            if (!transient || attempt >= RETRY_DELAYS_MS.length) throw error;
            const retryAfter = Number(error.response?.headers?.['retry-after']) * 1_000;
            await sleep(Math.min(MAX_RETRY_AFTER_MS, retryAfter > 0 ? retryAfter : RETRY_DELAYS_MS[attempt]));
        }
    }
}

const get = (url: string, options?: AxiosRequestConfig) => withRetry(() => http.get(url, options));
const post = (url: string, body: unknown, options?: AxiosRequestConfig) => withRetry(() => http.post(url, body, options));

function joinPlaces(places: unknown[]): string {
    const names = places.filter((place): place is string => typeof place === 'string').map(place => place.trim()).filter(Boolean);
    return [...new Set(names)].join('; ');
}

// Placeholders that say nothing about where the job is; the offices attached to the posting do.
const vagueLocation = /^(?:(?:multiple|various|several|\d+) (?:locations?|offices?)|hybrid|on-?site|in[- ]office|hq|headquarters)?$/i;

export async function scrapeGreenhouse(company: string, companyBonus: number = 0, report: ReportFailure = ignoreFailure): Promise<JobPosting[]> {
    try {
        const res = await get(
            `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(company)}/jobs?content=true`
        );
        return res.data.jobs
            .filter((job: any) => matchesTitle(job.title))
            .map((job: any) => {
                const named = (job.location?.name || '').trim();
                const loc = vagueLocation.test(named)
                    ? joinPlaces([named, ...(job.offices || []).map((office: any) => office.location || office.name)])
                    : named;
                const { isLocal, isRemoteEligible, locationScore } = parseLocation(loc, job.title);
                return {
                    id: `gh-${company}-${job.id}`,
                    postedAt: sourceDate(job.first_published),
                    sourceUpdatedAt: sourceDate(job.updated_at),
                    title: job.title,
                    company: company.toUpperCase(),
                    url: job.absolute_url,
                    location: loc,
                    description: job.content || '',
                    isRemote: isRemoteEligible,
                    isLocal,
                    locationScore,
                    score: scoreJob(job.content || '', job.title, locationScore, companyBonus),
                };
            });
    } catch (error) {
        report(describeFailure(error));
        return [];
    }
}

export async function scrapeLever(company: string, companyBonus: number = 0, report: ReportFailure = ignoreFailure): Promise<JobPosting[]> {
    try {
        const res = await get(`https://api.lever.co/v0/postings/${encodeURIComponent(company)}?mode=json`);
        return res.data
            .filter((job: any) => matchesTitle(job.text))
            .map((job: any) => {
                const loc = joinPlaces([job.categories?.location, ...(job.categories?.allLocations || [])]);
                const { isLocal, isRemoteEligible, locationScore } = parseLocation(loc, job.text);
                return {
                    id: `lever-${company}-${job.id}`,
                    remoteHint: job.workplaceType === 'remote',
                    title: job.text,
                    company,
                    url: job.hostedUrl,
                    location: loc,
                    description: job.descriptionPlain || '',
                    isRemote: isRemoteEligible,
                    isLocal,
                    locationScore,
                    score: scoreJob(job.descriptionPlain || '', job.text, locationScore, companyBonus),
                };
            });
    } catch (error) {
        report(describeFailure(error));
        return [];
    }
}

// Ashby office names can be internal labels such as "HQ"; the structured address holds the city.
function ashbyPlace(name: string | null | undefined, address: any): string {
    const label = (name || '').trim();
    const known = label.toLowerCase();
    const city = address?.addressLocality;
    if (!city || known.includes(String(city).toLowerCase())) return label;
    const place = [city, address.addressRegion].filter(Boolean).join(', ');
    return label ? `${label} (${place})` : place;
}

export async function scrapeAshby(company: string, companyBonus: number = 0, report: ReportFailure = ignoreFailure): Promise<JobPosting[]> {
    try {
        const res = await get(
            `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company)}?includeCompensation=true`
        );
        return (res.data.jobs || [])
            .filter((job: any) => matchesTitle(job.title))
            .map((job: any) => {
                const loc = joinPlaces([
                    ashbyPlace(job.location, job.address?.postalAddress),
                    ...(job.secondaryLocations || []).map((other: any) => ashbyPlace(other.location, other.address?.postalAddress ?? other.address)),
                ]);
                // Ashby also sets isRemote for hybrid roles, so prefer the explicit workplace type.
                const remote = job.workplaceType ? job.workplaceType === 'Remote' : Boolean(job.isRemote);
                const { isLocal, isRemoteEligible, locationScore } = parseLocation(remote ? `${loc} Remote` : loc, job.title);
                return {
                    id: `ashby-${company}-${job.id ?? job.jobUrl ?? job.applyUrl}`,
                    remoteHint: remote,
                    country: job.address?.postalAddress?.addressCountry || '',
                    postedAt: sourceDate(job.publishedAt),
                    postedDateKind: 'lastPublished' as const,
                    title: job.title,
                    company: company.toUpperCase(),
                    url: job.applyUrl || `https://jobs.ashbyhq.com/${encodeURIComponent(company)}/${job.id}`,
                    location: loc,
                    description: job.descriptionHtml || '',
                    isRemote: isRemoteEligible,
                    isLocal,
                    locationScore,
                    score: scoreJob(job.descriptionHtml || '', job.title, locationScore, companyBonus),
                    _ashbyCompensation: extractAshbyCompensation(job),
                };
            });
    } catch (error) {
        report(describeFailure(error));
        return [];
    }
}

export async function scrapeWorkday(board: WorkdayBoard, report: ReportFailure = ignoreFailure): Promise<JobPosting[]> {
    const base = `https://${board.tenant}.${board.datacenter}.myworkdayjobs.com`;
    const endpoint = `${base}/wday/cxs/${encodeURIComponent(board.tenant)}/${encodeURIComponent(board.site)}/jobs`;
    const detailBase = endpoint.replace(/\/jobs$/, '');
    const jobs: JobPosting[] = [];
    const companyBonus = companyBonusFor(board.displayName);
    let failedDetails = 0;

    try {
        let offset = 0;
        const limit = 20;
        const maxPostings = 10_000; // Stops a board that ignores the offset from looping forever.

        while (offset < maxPostings) {
            const res = await post(endpoint,
                { limit, offset, searchText: '', appliedFacets: {} },
                { headers: { 'Content-Type': 'application/json' } }
            );

            const postings: any[] = res.data.jobPostings || [];
            if (postings.length === 0) break;

            for (const job of postings) {
                const title = job.title || '';
                if (!matchesTitle(title)) continue;

                let loc = job.locationsText || job.location || '';
                let description = '';
                let country = '';
                let remoteHint = false;
                let url = `${base}/${encodeURIComponent(board.site)}${job.externalPath}`;

                // Search results shorten several offices to "3 Locations" and omit descriptions. Read the
                // posting itself when it could be eligible, and skip that request for the rest.
                const listed = parseLocation(loc, title);
                if (!loc || /^\d+ locations?$/i.test(loc) || listed.isLocal || listed.isRemoteEligible) {
                    try {
                        const info = (await get(`${detailBase}${job.externalPath}`)).data.jobPostingInfo;
                        loc = joinPlaces([info.location, ...(info.additionalLocations || [])]) || loc;
                        description = info.jobDescription || '';
                        country = info.country?.descriptor || '';
                        remoteHint = /^(?:fully )?remote$/i.test(info.remoteType || '');
                        url = info.externalUrl || url;
                    } catch {
                        failedDetails++;
                    }
                }
                const { isLocal, isRemoteEligible, locationScore } = parseLocation(remoteHint ? `${loc} Remote` : loc, title, country);

                jobs.push({
                    id: `wd-${board.tenant}-${job.externalPath}`,
                    title,
                    company: board.displayName,
                    url,
                    location: loc,
                    country,
                    remoteHint,
                    description,
                    isRemote: isRemoteEligible,
                    isLocal,
                    locationScore,
                    score: scoreJob(description, title, locationScore, companyBonus),
                });
            }

            if (postings.length < limit) break;
            offset += limit;
        }
        if (failedDetails) report(`Could not read the details of ${failedDetails} posting${failedDetails === 1 ? '' : 's'}`);
    } catch (error) {
        report(describeFailure(error));
    }

    return jobs;
}

// Scrape RemoteOK — indexes jobs from many ATS platforms, no company slug needed.
// Uses tag-based filtering to pre-filter for relevant roles.
export async function scrapeRemoteOK(report: ReportFailure = ignoreFailure): Promise<JobPosting[]> {
    const TAGS = settings.sources.remoteok.tags;
    const jobs: JobPosting[] = [];
    const seenIds = new Set<string>();

    for (const tag of TAGS) {
        try {
            const res = await get(`https://remoteok.com/api?tag=${encodeURIComponent(tag)}`, {
                headers: { 'User-Agent': 'jobs-radar/1.0 (personal job search tool)' },
            });
            // First element is metadata/legal notice, skip it
            const postings: any[] = (res.data || []).slice(1);

            for (const job of postings) {
                if (!job.slug || seenIds.has(job.id)) continue;
                seenIds.add(job.id);

                const title = job.position || '';
                if (!matchesTitle(title)) continue;

                const companyName = job.company || '';
                const companyBonus = companyBonusFor(companyName);
                const loc = job.location || '';
                const { isLocal, isRemoteEligible, locationScore } = parseLocation(loc, title);

                // RemoteOK is remote-only; apply configured country eligibility even for blank locations.
                const isRemote = parseLocation(loc || 'Remote', title).isRemoteEligible;

                const salary = (job.salary_min && job.salary_max)
                    ? { min: job.salary_min, max: job.salary_max }
                    : null;

                jobs.push({
                    id: `rok-${job.id}`,
                    remoteHint: true,
                    postedAt: sourceDate(job.date),
                    title,
                    company: companyName,
                    url: job.apply_url || job.url,
                    location: loc || 'Remote',
                    description: job.description || '',
                    isRemote,
                    isLocal,
                    locationScore,
                    score: scoreJob(job.description || '', title, locationScore, companyBonus),
                    _salary: salary,
                });
            }
        } catch (error) {
            report(`Tag "${tag}": ${describeFailure(error)}`);
        }
    }

    return jobs;
}

// Scrape Jobicy — indexes jobs from many ATS platforms, no company slug needed.
// Supports cursor-based pagination and tag/industry filtering.
export async function scrapeJobicy(report: ReportFailure = ignoreFailure): Promise<JobPosting[]> {
    const SEARCH_TAGS = settings.sources.jobicy.tags;
    const jobs: JobPosting[] = [];
    const seenIds = new Set<number>();

    for (const tag of SEARCH_TAGS) {
        try {
            let cursor: string | null = null;
            let page = 0;
            const MAX_PAGES = settings.sources.jobicy.maxPages;

            while (page < MAX_PAGES) {
                const params: Record<string, string> = { count: '20', tag };
                if (cursor) params.cursor = cursor;

                const res = await get('https://jobicy.com/api/v2/remote-jobs', { params });
                const data = res.data;
                const postings: any[] = data.jobs || [];
                if (postings.length === 0) break;

                for (const job of postings) {
                    if (seenIds.has(job.id)) continue;
                    seenIds.add(job.id);

                    const title = job.jobTitle || '';
                    if (!matchesTitle(title)) continue;

                    const companyName = job.companyName || '';
                    const companyBonus = companyBonusFor(companyName);
                    const loc = job.jobGeo || '';
                    const { isLocal, isRemoteEligible, locationScore } = parseLocation(loc, title);
                    const isRemote = isRemoteEligible;

                    const salary = (job.salaryMin && job.salaryCurrency === 'USD')
                        ? { min: job.salaryMin, max: job.salaryMax }
                        : null;

                    jobs.push({
                        id: `jcy-${job.id}`,
                        remoteHint: true,
                        postedAt: sourceDate(job.pubDate),
                        title,
                        company: companyName,
                        url: job.url,
                        location: loc || 'Remote',
                        description: job.jobDescription || '',
                        isRemote,
                        isLocal,
                        locationScore,
                        score: scoreJob(job.jobDescription || '', title, locationScore, companyBonus),
                        _salary: salary,
                    });
                }

                if (!data.hasMore) break;
                cursor = data.nextCursor ?? null;
                page++;
            }
        } catch (error) {
            report(`Tag "${tag}": ${describeFailure(error)}`);
        }
    }

    return jobs;
}
