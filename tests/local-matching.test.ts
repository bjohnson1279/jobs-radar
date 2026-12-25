import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settings } from '../src/config/loader.ts';
import { createLocationMatcher } from '../src/domain/location.ts';

const config = structuredClone(settings);
config.location.localPattern = '\\butah\\b|\\but\\b';
config.location.excludedLocalPattern = ',\\s*(?:CA|CO|GA|ID|NJ|NM|TX|WA)\\b';
config.location.tiers = [
    { label: 'Near', pattern: '\\blehi\\b', points: 30 },
    { label: 'Mid', pattern: '\\bsandy\\b|\\bhighland\\b', points: 10 },
];
const { parseLocation } = createLocationMatcher(config);

test('local places are not mistaken for countries that share a name or code', () => {
    for (const location of ['South Jordan, UT', 'West Jordan, Utah', 'Lehi, UT / CA', 'UT or CO', 'Lehi, UT / In Office',
        'Lehi, UT or in office', 'US-UT-Lehi', 'Utah | Hybrid']) {
        assert.equal(parseLocation(location).isLocal, true, location);
    }
});

test('a local office counts when the listing also names other places', () => {
    for (const location of ['Lehi; Austin, TX', 'Austin, TX; Lehi', 'Lehi, Utah; Atlanta, Georgia', 'Lehi, UT | Jersey City, New Jersey',
        'Lehi, UT; Albuquerque, New Mexico', 'London, UK; Lehi, UT', 'Lehi, UT; Toronto, Canada']) {
        const parsed = parseLocation(location);
        assert.equal(parsed.isLocal, true, location);
        assert.equal(parsed.locationScore, 30, location);
    }
    assert.equal(parseLocation('Pune; Lehi, UT', '', 'India').isLocal, true);
    const states = parseLocation('Arizona | Remote; Georgia | Remote; Idaho | Remote; Utah | Remote');
    assert.equal(states.isLocal, true);
    assert.equal(states.isRemoteEligible, true);
});

test('look-alike places elsewhere stay out of local results', () => {
    for (const location of ['Sandy Springs, Georgia', 'Highland, Indiana', 'Highland, CA', 'Lehi, India', 'London, UK', 'Amman, Jordan']) {
        assert.equal(parseLocation(location).isLocal, false, location);
    }
    assert.equal(parseLocation('Lehi', '', 'India').isLocal, false);
});

test('US state names no longer block remote eligibility, while real foreign countries still do', () => {
    for (const location of ['Remote - Georgia, United States', 'Remote - US (UT/ID/AZ)', 'Remote - New Mexico, USA']) {
        assert.equal(parseLocation(location).isRemoteEligible, true, location);
    }
    for (const location of ['Remote - US / CA', 'Remote - US / MX', 'Remote - US / Mexico', 'Remote - US or Jordan']) {
        assert.equal(parseLocation(location).isRemoteEligible, false, location);
    }
});
