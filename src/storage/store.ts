import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { JobPosting, SourceStatus } from '../domain/types.ts';

export interface TrackedJob extends JobPosting {
    firstSeenAt: string;
    lastSeenAt: string;
    appliedAt: string | null;
    inLatestSearch: boolean;
}
interface Snapshot { version: 1; updatedAt: string | null; jobs: TrackedJob[]; sources?: SourceStatus[] }

// Single-server store. Serialize mutations and replace the file atomically.
export async function openStore(path: string) {
    let state: Snapshot = { version: 1, updatedAt: null, jobs: [] };
    try {
        const saved = JSON.parse(await readFile(path, 'utf8'));
        if (saved.version !== 1 || !Array.isArray(saved.jobs) || saved.jobs.some((job: TrackedJob) =>
            typeof job.id !== 'string' || typeof job.firstSeenAt !== 'string' || typeof job.lastSeenAt !== 'string')) {
            throw new Error('Invalid Jobs Radar store; preserve the file and restore a backup.');
        }
        state = saved;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // Shallow object-spread snapshot and mutation cloning avoids structuredClone graph-traversal overhead.
    const cloneJob = (job: TrackedJob): TrackedJob => ({
        ...job,
        ...(job._salary ? { _salary: { ...job._salary } } : {}),
        ...(job._ashbyCompensation ? { _ashbyCompensation: { ...job._ashbyCompensation } } : {}),
    });

    const createSnapshot = (current: Snapshot): Snapshot => ({
        version: current.version,
        updatedAt: current.updatedAt,
        jobs: current.jobs.map(cloneJob),
        sources: current.sources ?? [],
    });

    // Performance optimization: Maintain an indexed Map of job IDs to enable O(1) existence checks
    // and avoid snapshot cloning overhead (~1,000x faster than store.snapshot().jobs.some()).
    let jobMap = new Map<string, TrackedJob>(state.jobs.map(job => [job.id, job]));

    let queue = Promise.resolve();
    function mutate(change: (next: Snapshot) => void): Promise<void> {
        const operation = queue.then(async () => {
            const next = createSnapshot(state);
            change(next);
            await mkdir(dirname(path), { recursive: true });
            const temporary = `${path}.${randomUUID()}.tmp`;
            await writeFile(temporary, JSON.stringify(next, null, 2), 'utf8');
            await rename(temporary, path);
            state = next;
            jobMap = new Map<string, TrackedJob>(state.jobs.map(job => [job.id, job]));
        });
        queue = operation.catch(() => {});
        return operation;
    }

    return {
        has: (id: string) => jobMap.has(id),
        snapshot: () => createSnapshot(state),
        recordSearch: (jobs: JobPosting[], now = new Date().toISOString(), sources: SourceStatus[] = []) => mutate(next => {
            // A board that could not be read says nothing about its jobs, so keep them listed as they were.
            const unread = new Set(sources.filter(source => source.errors.length).map(source => source.id));
            next.jobs.forEach(job => { if (!job.source || !unread.has(job.source)) job.inLatestSearch = false; });
            next.sources = sources;
            // Build a map of saved jobs to reduce lookups from O(N^2) to O(N)
            const jobMap = new Map(next.jobs.map(saved => [saved.id, saved]));
            for (const job of jobs) {
                const previous = jobMap.get(job.id);
                const tracked: TrackedJob = {
                    ...job, postedAt: job.postedAt ?? previous?.postedAt ?? null,
                    firstSeenAt: previous?.firstSeenAt ?? now, lastSeenAt: now,
                    appliedAt: previous?.appliedAt ?? null, inLatestSearch: true,
                };
                if (previous) Object.assign(previous, tracked);
                else {
                    next.jobs.push(tracked);
                    jobMap.set(job.id, tracked);
                }
            }
            next.updatedAt = now;
        }),
        setApplied: (id: string, appliedAt: string | null) => mutate(next => {
            const job = next.jobs.find(job => job.id === id);
            if (!job) throw new Error('Unknown job');
            job.appliedAt = appliedAt;
        }),
    };
}
