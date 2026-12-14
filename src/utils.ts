import type { DataMapping } from './types.js';

type DatasetItem = Record<string, unknown>;

// Maps common country name variants to ISO 3166-1 alpha-2 codes.
// HubSpot accepts ISO codes for all countries, making them the stable target format.
// Only variants that differ from the exact ISO code need entries here.
const COUNTRY_NAME_TO_ISO: Record<string, string> = {
    // Modern renames not yet in many datasets
    czechia: 'CZ',
    'czech republic': 'CZ',
    'north macedonia': 'MK',
    'republic of north macedonia': 'MK',
    'macedonia (fyrom)': 'MK',
    eswatini: 'SZ',
    swaziland: 'SZ',
    'timor-leste': 'TL',
    'east timor': 'TL',
    myanmar: 'MM',
    'myanmar (burma)': 'MM',
    burma: 'MM',
    // Common English name variants
    russia: 'RU',
    'russian federation': 'RU',
    'south korea': 'KR',
    'republic of korea': 'KR',
    'north korea': 'KP',
    "democratic people's republic of korea": 'KP',
    iran: 'IR',
    'islamic republic of iran': 'IR',
    syria: 'SY',
    'syrian arab republic': 'SY',
    'ivory coast': 'CI',
    "cote d'ivoire": 'CI',
    "côte d'ivoire": 'CI',
    'democratic republic of the congo': 'CD',
    'dr congo': 'CD',
    'republic of the congo': 'CG',
    congo: 'CG',
    'united kingdom': 'GB',
    'great britain': 'GB',
    england: 'GB',
    'united states': 'US',
    'united states of america': 'US',
    usa: 'US',
    'united arab emirates': 'AE',
    uae: 'AE',
    taiwan: 'TW',
    'republic of china': 'TW',
    'vietnam': 'VN',
    'viet nam': 'VN',
    laos: 'LA',
    "lao people's democratic republic": 'LA',
    moldova: 'MD',
    'republic of moldova': 'MD',
    'palestine': 'PS',
    'state of palestine': 'PS',
    kosovo: 'XK',
    'republic of kosovo': 'XK',
    netherlands: 'NL',
    holland: 'NL',
    'cabo verde': 'CV',
    'cape verde': 'CV',
    brunei: 'BN',
    'brunei darussalam': 'BN',
    macau: 'MO',
    macao: 'MO',
    tanzania: 'TZ',
    'united republic of tanzania': 'TZ',
    bolivia: 'BO',
    'plurinational state of bolivia': 'BO',
    venezuela: 'VE',
    'bolivarian republic of venezuela': 'VE',
};

const normalizeCountry = (value: string): string => {
    return COUNTRY_NAME_TO_ISO[value.toLowerCase().trim()] ?? value;
};

/**
 * Retrieves a value from a nested object using dot notation path (e.g., "user.profile.name")
 */
export const getValueAtPath = (obj: DatasetItem, path: string): unknown => {
    return path.split('.').reduce<unknown>((acc, key) => {
        if (acc == null || typeof acc !== 'object') return undefined;
        return (acc as DatasetItem)[key];
    }, obj);
};

/**
 * Maps a single dataset item to HubSpot company properties using the provided field mappings.
 * All values are converted to strings since HubSpot handles type coercion internally.
 */
const serializeValue = (v: unknown): string => (typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * A source value is writable only when mapping it would actually send something to HubSpot.
 * Empty arrays are excluded: joining them yields '', which would blank an existing
 * HubSpot property instead of leaving it untouched.
 */
const isWritableValue = (v: unknown): boolean =>
    v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0);

export const mapItemToProperties = (
    item: DatasetItem,
    dataMappings: ReadonlyArray<Pick<DataMapping, 'source' | 'target'>>,
): Record<string, string> => {
    const properties: Record<string, string> = {};

    for (const mapping of dataMappings) {
        const value = getValueAtPath(item, mapping.source);
        if (isWritableValue(value)) {
            const raw = Array.isArray(value)
                ? value.map(serializeValue).join(';')
                : serializeValue(value);
            properties[mapping.target] = mapping.target === 'country' ? normalizeCountry(raw) : raw;
        }
    }

    return properties;
};

/**
 * Returns the mapping sources that never resolve to a writable value on any dataset
 * row. With no source whitelist, a typo'd source is silently skipped on every row —
 * this keeps that misconfiguration diagnosable.
 */
export const findDeadSources = (
    leads: ReadonlyArray<DatasetItem>,
    sources: ReadonlyArray<string>,
): string[] => {
    return sources.filter((source) => !leads.some((lead) => isWritableValue(getValueAtPath(lead, source))));
};

const hasValue = (v: unknown): boolean => {
    if (v === null || v === undefined) return false;
    if (typeof v === 'string') return v.trim().length > 0;
    return true;
};

/**
 * Removes keys from `properties` that the caller wants to preserve on the
 * existing HubSpot record. A key is preserved (deleted from the patch) when
 * the existing record already has a non-empty value for it.
 */
export const filterSkippedProperties = (
    properties: Record<string, string>,
    existing: Record<string, unknown>,
    skipTargets: string[],
): Record<string, string> => {
    if (skipTargets.length === 0) return properties;
    const out = { ...properties };
    for (const target of skipTargets) {
        if (hasValue(existing[target])) delete out[target];
    }
    return out;
};

/**
 * Normalizes a URL for comparison by stripping protocol, www prefix, and trailing slashes.
 */
export const normalizeUrl = (url: string): string => {
    let normalized = url.trim().toLowerCase();
    normalized = normalized.replace(/^https?:\/\//, '');
    normalized = normalized.replace(/^www\./, '');
    normalized = normalized.replace(/\/+$/, '');
    return normalized;
};

/**
 * The host part of a URL after `normalizeUrl` (`https://www.Acme.com/about?x=1` → `acme.com`).
 */
export const urlHost = (url: string): string => normalizeUrl(url).split(/[/?#]/, 1)[0];

/** Whether a host looks like a real web host: dotted, no empty labels, no whitespace. */
export const isHostLike = (host: string): boolean => /^[^\s./]+(\.[^\s./]+)+$/.test(host);

/**
 * The normalized target URLs of one import batch. Every batch scans the whole shared
 * enrichment dataset; `keyOf` decides which dataset URLs this batch retains, so memory
 * stays bounded by the batch instead of the dataset. Both import modes use this one filter.
 */
export interface TargetUrlSet {
    /** Number of distinct normalized target URLs (blank mapping URLs are not targets). */
    readonly size: number;
    /** The normalized key of `url` when it is a target; `null` for non-targets and blank or non-string values. */
    keyOf: (url: unknown) => string | null;
    isTarget: (url: unknown) => boolean;
    /** Whether `url` is not a target but shares its host with one (e.g. `acme.com/about` vs target `acme.com`). */
    isSameHostNonTarget: (url: unknown) => boolean;
}

export const buildTargetUrlSet = (companyUrlMapping: ReadonlyArray<{ url?: string | null }>): TargetUrlSet => {
    const keys = new Set<string>();
    for (const { url } of companyUrlMapping) {
        if (!url?.trim()) continue;
        const key = normalizeUrl(url);
        if (key) keys.add(key);
    }
    const hosts = new Set([...keys].map(urlHost).filter(Boolean));
    const keyOf = (url: unknown): string | null => {
        if (typeof url !== 'string' || !url.trim()) return null;
        const key = normalizeUrl(url);
        return keys.has(key) ? key : null;
    };
    const isSameHostNonTarget = (url: unknown): boolean =>
        typeof url === 'string' && !!url.trim() && keyOf(url) === null && hosts.has(urlHost(url));
    return { size: keys.size, keyOf, isTarget: (url) => keyOf(url) !== null, isSameHostNonTarget };
};

/**
 * Incremental `findDeadSources` over rows seen one batch at a time, so a dataset-wide
 * answer needs no retained rows. `settled` turns true once every source has resolved,
 * after which callers can stop feeding rows.
 */
export const createDeadSourceTracker = (sources: ReadonlyArray<string>) => {
    let remaining = [...sources];
    return {
        get settled(): boolean {
            return remaining.length === 0;
        },
        observe(rows: ReadonlyArray<DatasetItem>): void {
            if (remaining.length > 0) remaining = findDeadSources(rows, remaining);
        },
        get deadSources(): string[] {
            return [...remaining];
        },
    };
};
