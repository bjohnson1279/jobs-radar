let state = { jobs: [], updatedAt: null, refreshing: false, error: null };
const results = document.querySelector('#jobs');
const status = document.querySelector('#status');
const refresh = document.querySelector('#refresh');
const query = document.querySelector('#query');
const clearQueryBtn = document.querySelector('#clear-query');
const locationFilter = document.querySelector('#location');
const applicationFilter = document.querySelector('#applications');
function ageLabel(date, label) {
    if (!date) return `${label} unknown`;
    const days = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 86400000));
    return `${label} ${days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} ago`}`;
}
function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}
function renderSourceErrors() {
    const failed = (state.sources || []).filter(source => source.errors.length);
    const panel = document.querySelector('#source-errors');
    if (!panel) return;
    panel.hidden = !failed.length || state.refreshing;
    panel.querySelector('summary').textContent = `${failed.length} of ${(state.sources || []).length} job boards could not be fully read. Their earlier listings are kept.`;
    panel.querySelector('ul').replaceChildren(...failed.map(source => element('li', `${source.label}: ${source.errors.join('; ')}`)));
}
function render() {
    renderSourceErrors();
    if (state.profile) {
        document.querySelector('#profile-description').textContent = state.profile.description;
        const label = state.profile.locationLabel;
        const remoteLabel = `Remote (${state.profile.country})`;
        locationFilter.options[0].textContent = state.profile.includeLocal && state.profile.includeRemote ? `${label} + ${remoteLabel}` : state.profile.includeLocal ? label : remoteLabel;
        locationFilter.options[1].textContent = label;
        locationFilter.options[1].disabled = !state.profile.includeLocal;
        locationFilter.options[2].textContent = state.profile.includeLocal ? `${remoteLabel} outside ${label}` : remoteLabel;
        locationFilter.options[2].disabled = !state.profile.includeRemote;
    }
    if (clearQueryBtn) {
        clearQueryBtn.hidden = !query.value;
    }
    const term = query.value.trim().toLowerCase();
    // Evaluate status/location filters before text matching, short-circuiting on company/title before description.
    const jobs = state.jobs.filter(job =>
        (applicationFilter.value === 'all' || (applicationFilter.value === 'applied' ? !!job.appliedAt : !job.appliedAt && job.inLatestSearch))
        && (locationFilter.value === 'all' || (locationFilter.value === 'local' ? job.isLocal : job.isRemote && (!state.profile?.includeLocal || !job.isLocal)))
        && (!term
            || job.company.toLowerCase().includes(term)
            || job.title.toLowerCase().includes(term)
            || (job.description && job.description.toLowerCase().includes(term))));
    results.replaceChildren();
    refresh.disabled = state.refreshing;
    refresh.setAttribute('aria-busy', state.refreshing ? 'true' : 'false');
    refresh.textContent = state.refreshing ? 'Searching…' : 'Search job boards';
    status.textContent = state.error || (state.refreshing ? 'Searching job boards. This can take a few minutes…'
        : state.updatedAt ? `${jobs.length} ${jobs.length === 1 ? 'match' : 'matches'} · Highest score first · Updated ${new Date(state.updatedAt).toLocaleString()}`
            : 'No search yet. Search job boards to load current listings.');
    if (!state.updatedAt) {
        const emptyState = element('div');
        emptyState.append(element('p', 'No job listings loaded yet. Search configured job boards to discover and rank opportunities.'));
        const searchBtn = element('button', 'Search job boards');
        searchBtn.setAttribute('aria-label', 'Search job boards to find and rank job listings');
        searchBtn.disabled = state.refreshing;
        searchBtn.addEventListener('click', () => refresh.click());
        emptyState.append(searchBtn);
        results.append(emptyState);
    } else if (!jobs.length) {
        const emptyState = element('div');
        emptyState.append(element('p', 'No listings match these filters. Try a broader search or refresh the job boards.'));
        if (query.value || locationFilter.value !== 'all' || applicationFilter.value !== 'unapplied') {
            const clearBtn = element('button', 'Clear filters');
            clearBtn.setAttribute('aria-label', 'Clear active filters and show all listings');
            clearBtn.addEventListener('click', () => {
                query.value = '';
                locationFilter.value = 'all';
                applicationFilter.value = 'unapplied';
                render();
                status.textContent = 'Filters cleared. Showing all listings.';
                query.focus();
            });
            emptyState.append(clearBtn);
        }
        results.append(emptyState);
    }
    for (const job of jobs) {
        const card = element('article');
        const titleId = `job-title-${job.id}`;
        card.setAttribute('aria-labelledby', titleId);
        const heading = element('div', undefined, 'heading');
        const info = element('div');
        const titleHeading = element('h2', job.title);
        titleHeading.id = titleId;
        info.append(titleHeading, element('p', `${job.company} · ${job.location || 'Location unspecified'}`, 'meta'));
        const score = element('div', undefined, 'score');
        score.setAttribute('role', 'img');
        score.setAttribute('aria-label', `Fit score: ${job.score} out of 100`);
        score.append(element('strong', String(job.score)), element('small', 'FIT / 100'));
        score.title = 'Weighted fit normalized to 0–100. Rounded ties retain the underlying ranking.';
        const dates = element('p', job.postedAt ? ageLabel(job.postedAt, job.postedDateKind === 'lastPublished' ? 'Last published' : 'Posted') : `${ageLabel(job.firstSeenAt, 'First seen')} · Posting date unknown`, 'meta');
        dates.title = `Posted: ${job.postedAt || 'Unknown'}; First seen: ${job.firstSeenAt}; Last seen: ${job.lastSeenAt}`;
        info.append(dates, element('p', `${ageLabel(job.lastSeenAt, 'Last seen')}${job.inLatestSearch ? '' : ' · Not returned in latest search'}`, 'meta'));
        if (job.appliedAt) info.append(element('p', `Applied ${new Date(job.appliedAt).toLocaleString()}`, 'applied'));
        heading.append(info, score); card.append(heading);
        const actions = element('div', undefined, 'application-actions');
        const inputId = `app-date-${job.id}`;
        const dateLabel = element('label', 'Application date');
        dateLabel.setAttribute('for', inputId);
        const dateInput = element('input'); dateInput.type = 'date';
        dateInput.id = inputId;
        const today = new Date();
        const localToday = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
        dateInput.max = localToday;
        dateInput.value = job.appliedAt ? new Date(job.appliedAt).toLocaleDateString('en-CA') : localToday;
        dateInput.setAttribute('aria-label', `Application date for ${job.title} at ${job.company}`);
        dateLabel.append(dateInput); actions.append(dateLabel);
        const save = element('button', job.appliedAt ? 'Update application date' : 'Mark as applied');
        save.setAttribute('aria-label', `${job.appliedAt ? 'Update application date' : 'Mark as applied'} for ${job.title} at ${job.company}`);
        const undo = element('button', 'Undo applied');
        undo.setAttribute('aria-label', `Undo applied status for ${job.title} at ${job.company}`);
        async function update(applied) {
            if (applied && (!dateInput.value || !dateInput.checkValidity())) {
                dateInput.reportValidity?.();
                dateInput.focus();
                status.textContent = 'Choose a valid application date.';
                return;
            }
            if (!applied && !window.confirm(`Remove applied status for "${job.title}" at ${job.company}?`)) {
                status.textContent = 'Undo applied cancelled.';
                return;
            }
            save.disabled = true; undo.disabled = true;
            const targetBtn = applied ? save : undo;
            const origText = targetBtn.textContent;
            targetBtn.setAttribute('aria-busy', 'true');
            targetBtn.textContent = applied ? 'Saving…' : 'Removing…';
            try {
                const response = await fetch('/api/application', {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Jobs-Radar': 'application' },
                    body: JSON.stringify({ id: job.id, applied, ...(applied ? { appliedAt: new Date(`${dateInput.value}T00:00:00`).toISOString() } : {}) }),
                });
                if (!response.ok) throw new Error((await response.json()).error || 'Could not save application.');
                await load();
                status.textContent += applied ? ' · Application saved.' : ' · Applied status removed.';
            } catch (error) {
                status.textContent = error.message;
                save.disabled = false; undo.disabled = false;
                targetBtn.removeAttribute('aria-busy');
                targetBtn.textContent = origText;
            }
        }
        save.addEventListener('click', () => update(true));
        undo.addEventListener('click', () => update(false));
        actions.append(save); if (job.appliedAt) actions.append(undo);
        card.append(actions);
        const criteria = element('div', undefined, 'criteria');
        for (const [label, signals] of [['Pros', job.pros], ['Cons', job.cons]]) {
            const column = element('section', undefined, label === 'Cons' ? 'cons' : 'pros');
            column.append(element('h3', label));
            const list = element('ul');
            for (const signal of signals) list.append(element('li', `${signal.label} (${signal.contribution > 0 ? '+' : ''}${signal.contribution})`));
            if (!signals.length) list.append(element('li', label === 'Cons' ? 'No penalty wording detected' : 'No positive criteria detected'));
            column.append(list); criteria.append(column);
        }
        card.append(criteria);
        const details = element('details');
        const descId = `job-desc-${job.id}`;
        const summary = element('summary', 'Job description');
        summary.setAttribute('aria-label', `Job description for ${job.title} at ${job.company}`);
        summary.setAttribute('aria-controls', descId);
        summary.setAttribute('aria-expanded', 'false');
        details.addEventListener('toggle', () => {
            summary.setAttribute('aria-expanded', details.open ? 'true' : 'false');
        });
        const descPara = element('p', job.description || 'Description unavailable from this source.', 'description');
        descPara.id = descId;
        details.append(summary, descPara);
        card.append(details);
        try {
            const url = new URL(job.url);
            if (['https:', 'http:'].includes(url.protocol)) {
                const link = element('a', 'View original listing ↗');
                link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
                link.setAttribute('aria-label', `View original listing for ${job.title} at ${job.company} (opens in new tab)`);
                const paragraph = element('p'); paragraph.append(link); card.append(paragraph);
            }
        } catch { /* Invalid listing URLs are omitted. */ }
        results.append(card);
    }
}
async function load() {
    try {
        const response = await fetch('/api/jobs');
        if (!response.ok) throw new Error();
        state = await response.json(); render();
    } catch { status.textContent = 'Unable to reach Jobs Radar. Check that the local server is running.'; }
    if (state.refreshing) setTimeout(load, 2000);
}
refresh.addEventListener('click', async () => {
    refresh.disabled = true;
    try {
        const response = await fetch('/api/refresh', { method: 'POST', headers: { 'X-Jobs-Radar': 'refresh' } });
        if (!response.ok) throw new Error();
        await load();
    } catch { status.textContent = 'Unable to start search. Try again.'; refresh.disabled = false; }
});
function clearQuery() {
    if (!query.value) return;
    query.value = '';
    render();
    status.textContent = 'Search filter cleared. Showing all matching listings.';
    query.focus();
}
if (clearQueryBtn) {
    clearQueryBtn.addEventListener('click', clearQuery);
}
query.addEventListener('input', render);
query.addEventListener('search', render);
query.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && query.value) {
        event.preventDefault();
        clearQuery();
    }
});
document.addEventListener('keydown', (event) => {
    if (event.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
        event.preventDefault();
        query.focus();
        query.select?.();
    }
});
locationFilter.addEventListener('change', render);
applicationFilter.addEventListener('change', render);
load();
