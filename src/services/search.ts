import type { JobPosting, SourceStatus } from '../domain/types.ts';
import { settings } from '../config/loader.ts';
import { scrapeGreenhouse, scrapeLever, scrapeAshby, scrapeWorkday, scrapeRemoteOK, scrapeJobicy, type ReportFailure } from '../providers/index.ts';
import { deduplicateJobs, formatJob } from '../presentation/output.ts';
import { companyBonusFor, isBlocklisted } from '../domain/scoring.ts';
import { rankJobs } from '../domain/ranking.ts';

interface Source { id: string; label: string; scrape: (report: ReportFailure) => Promise<JobPosting[]> }

function configuredSources(): Source[][] {
    const sources = settings.sources;
    const boards = (key: string, label: string, names: string[], scrape: typeof scrapeGreenhouse): Source[] => names.map(name => ({
        id: `${key}:${name}`, label: `${label} ${name}`, scrape: report => scrape(name, companyBonusFor(name), report),
    }));
    return [
        boards('greenhouse', 'Greenhouse', sources.greenhouse, scrapeGreenhouse),
        boards('lever', 'Lever', sources.lever, scrapeLever),
        boards('ashby', 'Ashby', sources.ashby, scrapeAshby),
        sources.workday.map(board => ({
            id: `workday:${board.tenant}/${board.site}`, label: `Workday ${board.displayName}`, scrape: report => scrapeWorkday(board, report),
        })),
        sources.remoteok.enabled ? [{ id: 'remoteok', label: 'RemoteOK', scrape: scrapeRemoteOK }] : [],
        sources.jobicy.enabled ? [{ id: 'jobicy', label: 'Jobicy', scrape: scrapeJobicy }] : [],
    ];
}

async function readSource({ id, label, scrape }: Source): Promise<{ jobs: JobPosting[]; status: SourceStatus }> {
    const errors: string[] = [];
    const jobs = (await scrape(reason => errors.push(reason))).map(job => ({ ...job, source: id }));
    console.log(`${label}: ${jobs.length} matching titles${errors.length ? ` - FAILED: ${errors.join('; ')}` : ''}`);
    return { jobs, status: { id, label, matches: jobs.length, errors } };
}

export async function collectJobs(): Promise<{ jobs: JobPosting[]; sources: SourceStatus[] }> {
    // Providers are independent services, so read them side by side but take each one's boards in turn.
    const groups = await Promise.all(configuredSources().map(async group => {
        const results = [];
        for (const source of group) results.push(await readSource(source));
        return results;
    }));
    const results = groups.flat();
    return {
        jobs: deduplicateJobs(results.flatMap(result => result.jobs).filter(job => !isBlocklisted(job.company))),
        sources: results.map(result => result.status),
    };
}

export async function run() {
    const ranked = rankJobs((await collectJobs()).jobs);
    const localRanked = settings.location.includeLocal ? ranked.filter(job => job.isLocal) : [];
    const remoteRanked = ranked.filter(job => job.isRemote && (!settings.location.includeLocal || !job.isLocal));
    console.log(`\n=== LOCAL MATCHES: ${settings.location.label} (${localRanked.length}) ===`);
    console.log(settings.location.tiers.map(tier => `${tier.label}: +${tier.points}`).join(' | '));
    localRanked.slice(0, settings.output.limit).forEach(job => console.log(formatJob(job)));
    console.log(`\n=== REMOTE MATCHES (${remoteRanked.length}) ===`);
    remoteRanked.slice(0, settings.output.limit).forEach(job => console.log(formatJob(job)));
}
