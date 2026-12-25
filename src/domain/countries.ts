const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
const regions = new Map<string, string>();
for (let first = 65; first <= 90; first++) {
    for (let second = 65; second <= 90; second++) {
        const code = String.fromCharCode(first, second);
        const name = displayNames.of(code);
        if (name && name !== code) regions.set(code, name);
    }
}

// State names and codes collide with countries (Georgia, Jersey in New Jersey, CO, IN), so a
// United States profile must not read them as foreign.
const usStates = new Map(Object.entries({
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
    DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
    KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan',
    MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
    NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
    OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee',
    TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
}));
const usHomonyms = /\b(?:new (?:mexico|jersey)|jersey city|georgia|(?:south|west) jordan)\b/giu;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literalPattern = (names: string[]) => new RegExp(
    `(?:^|[^\\p{L}\\p{N}])(?:${names.sort((a, b) => b.length - a.length).map(escapeRegex).join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu',
);

export function createCountryMatcher(country: { name: string; aliases: string[] }) {
    const names = [country.name, ...country.aliases];
    const targetNames = new Set(names.map(name => name.toLowerCase()));
    const targetCodes = new Set([...regions].filter(([code, name]) => targetNames.has(code.toLowerCase()) || targetNames.has(name.toLowerCase())).map(([code]) => code));
    const accepted = literalPattern(names);
    // Country names supplement the profile's city/region exclusions. Short codes
    // remain explicit aliases, since many conflict with state abbreviations.
    const foreignNames = [...regions].filter(([code]) => !targetCodes.has(code)).map(([, name]) => name);
    const foreign = literalPattern(foreignNames);
    const foreignCodes = [...regions.keys()].filter(code => !targetCodes.has(code));
    const isUnitedStates = targetCodes.has('US');
    // Codes match in capitals only: "or in office" is not India.
    const separatedForeignCode = new RegExp(`(?:[/;|&]|\\b(?:and|or|AND|OR)\\b)\\s*(${foreignCodes.join('|')})(?=$|[^\\p{L}\\p{N}])`, 'gu');
    const endsWithTarget = new RegExp(`${accepted.source.replace(/\(\?=.*$/u, '')}\\s*$`, 'iu');
    const hasForeignCode = (text: string) => {
        for (const match of text.matchAll(separatedForeignCode)) {
            // "UT / CA" lists states, while "US / CA" lists countries.
            if (!isUnitedStates || !usStates.has(match[1]) || endsWithTarget.test(text.slice(0, match.index))) return true;
        }
        return false;
    };
    const withoutHomonyms = (text: string) => isUnitedStates ? text.replace(usHomonyms, ' ') : text;
    const stateNames = literalPattern([...usStates.values()]);
    // Pre-compile global regex once to avoid recompiling on every withoutTarget invocation
    const acceptedGlobal = new RegExp(accepted.source, 'giu');
    return {
        matches: (text: string) => accepted.test(text),
        foreign: (text: string) => foreign.test(withoutHomonyms(text)) || hasForeignCode(text),
        namesState: (text: string) => isUnitedStates && stateNames.test(text),
        withoutTarget: (text: string) => withoutHomonyms(text).replace(acceptedGlobal, ' '),
    };
}
