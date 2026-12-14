import { describe, it, expect } from 'vitest';
import type { CompanyUrlMapping, ContactImportStats, LeadsEnrichmentRow } from '../types.js';
import {
    assertSomeCompaniesMatch,
    assertSomeWritesSucceeded,
    assertVerificationDataPresent,
    createStartUrlScan,
    createVerificationDataScan,
    deriveCompanyStatus,
    observeStartUrl,
    observeVerificationData,
} from '../failStates.js';
import { buildTargetUrlSet } from '../utils.js';

describe('assertSomeCompaniesMatch', () => {
    const leadsByUrl = new Map<string, LeadsEnrichmentRow[]>([
        ['example.com', [{ email: 'a@b.com' }]],
    ]);
    const scanOf = (mapping: CompanyUrlMapping[], datasetUrls: unknown[]) => {
        const scan = createStartUrlScan();
        const targets = buildTargetUrlSet(mapping);
        for (const url of datasetUrls) observeStartUrl(scan, url, targets);
        return scan;
    };

    it('throws when nothing matches and no dataset start URL looks like a web host', () => {
        const mapping: CompanyUrlMapping[] = [
            { url: 'https://other.com', companyId: 'c1' },
            { url: 'https://nope.com', companyId: 'c2' },
        ];
        const scan = scanOf(mapping, ['N/A', 'Acme Inc', '  ', 'https://']);
        expect(() => assertSomeCompaniesMatch(mapping, new Map(), scan)).toThrow(
            /None of the 2 company URL\(s\) matched any dataset item\. Check that the enrichment actor's originalStartUrl matches/,
        );
    });

    it('throws when nothing matches and an item shares a company host but not its URL', () => {
        const mapping: CompanyUrlMapping[] = [
            { url: 'other.com', companyId: 'c1' },
            { url: 'nope.com', companyId: 'c2' },
        ];
        const scan = scanOf(mapping, ['https://unrelated.example', 'https://www.other.com/contact']);
        expect(scan.sameHostNonTarget).toBe(true);
        expect(() => assertSomeCompaniesMatch(mapping, new Map(), scan)).toThrow(/None of the 2/);
    });

    it('does not throw when no company in the batch has a URL', () => {
        const mapping: CompanyUrlMapping[] = [
            { url: '', companyId: 'c1' },
            { companyId: 'c2' },
            { url: '   ', companyId: 'c3' },
        ];
        // Even with no plausible start URL anywhere: there is nothing to match.
        expect(() => assertSomeCompaniesMatch(mapping, new Map(), createStartUrlScan())).not.toThrow();
    });

    it("does not throw when nothing matches but the dataset's items are other, well-formed companies", () => {
        const mapping: CompanyUrlMapping[] = [
            { url: 'https://other.com', companyId: 'c1' },
            { url: 'https://nope.com', companyId: 'c2' },
        ];
        const scan = scanOf(mapping, ['https://example.com', 'https://another.example/']);
        expect(scan).toEqual({ anyHostLikeStartUrl: true, sameHostNonTarget: false });
        expect(() => assertSomeCompaniesMatch(mapping, leadsByUrl, scan)).not.toThrow();
    });

    it('does not throw when at least one URL matches (normalized), even with a format signal', () => {
        const mapping: CompanyUrlMapping[] = [
            { url: 'https://www.EXAMPLE.com/', companyId: 'c1' },
            { url: 'https://nope.com', companyId: 'c2' },
        ];
        expect(() => assertSomeCompaniesMatch(mapping, leadsByUrl, createStartUrlScan())).not.toThrow();
    });
});

describe('observeStartUrl', () => {
    const targets = buildTargetUrlSet([{ url: 'acme.com' }]);

    it('flags a host-like start URL and ignores blank or non-string values', () => {
        const scan = createStartUrlScan();
        for (const url of [undefined, null, 42, '', '   ', 'https://', 'not a url', 'localhost']) observeStartUrl(scan, url, targets);
        expect(scan.anyHostLikeStartUrl).toBe(false);
        observeStartUrl(scan, 'HTTPS://Sub.Example.co.uk/path?q=1', targets);
        expect(scan.anyHostLikeStartUrl).toBe(true);
    });

    it('flags same-host non-targets only, not exact (normalized) target matches', () => {
        const scan = createStartUrlScan();
        observeStartUrl(scan, 'http://www.ACME.com/', targets);
        expect(scan.sameHostNonTarget).toBe(false);
        observeStartUrl(scan, 'https://acme.com/about', targets);
        expect(scan.sameHostNonTarget).toBe(true);
    });
});

describe('assertSomeWritesSucceeded', () => {
    it('throws when nothing was written and at least one company had an error', () => {
        expect(() => assertSomeWritesSucceeded({
            totalCreated: 0, totalUpdated: 0, totalFailed: 0, anyCompanyHadError: true,
        })).toThrow(/All lead writes failed/);
    });

    it('does not throw when at least one write succeeded', () => {
        expect(() => assertSomeWritesSucceeded({
            totalCreated: 1, totalUpdated: 0, totalFailed: 0, anyCompanyHadError: true,
        })).not.toThrow();
        expect(() => assertSomeWritesSucceeded({
            totalCreated: 0, totalUpdated: 1, totalFailed: 0, anyCompanyHadError: true,
        })).not.toThrow();
    });

    it('throws when nothing was written and some contact writes failed', () => {
        expect(() => assertSomeWritesSucceeded({
            totalCreated: 0, totalUpdated: 0, totalFailed: 2, anyCompanyHadError: false,
        })).toThrow(/2 failed/);
    });

    it('does not throw when zero writes but no errors (e.g. every row had no email)', () => {
        expect(() => assertSomeWritesSucceeded({
            totalCreated: 0, totalUpdated: 0, totalFailed: 0, anyCompanyHadError: false,
        })).not.toThrow();
    });
});

describe('deriveCompanyStatus', () => {
    const base = (over: Partial<ContactImportStats> = {}): ContactImportStats => ({
        created: 0, updated: 0, skipped: 0, failed: 0, rowsTotal: 0, ...over,
    });

    it('returns "failed" when every row errored and nothing was written', () => {
        expect(deriveCompanyStatus(base({ rowsTotal: 2, failed: 2, error: 'boom' }))).toBe('failed');
    });

    it('returns "imported" when some writes succeeded, even with errors', () => {
        expect(deriveCompanyStatus(base({ rowsTotal: 2, created: 1, failed: 1, error: 'boom' }))).toBe('imported');
        expect(deriveCompanyStatus(base({ rowsTotal: 2, updated: 1, failed: 1, error: 'boom' }))).toBe('imported');
    });

    it('returns "imported" when rowsTotal is 0 (nothing to do is not a failure)', () => {
        expect(deriveCompanyStatus(base({ rowsTotal: 0 }))).toBe('imported');
    });

    it('returns "imported" when there is no error even if no writes happened', () => {
        // e.g. every row had no email — skipped but not an error
        expect(deriveCompanyStatus(base({ rowsTotal: 2, skipped: 2 }))).toBe('imported');
    });
});

describe('assertVerificationDataPresent', () => {
    const scanOf = (...batches: LeadsEnrichmentRow[][]) => {
        const scan = createVerificationDataScan();
        for (const leads of batches) observeVerificationData(scan, leads);
        return scan;
    };

    it('throws when flag is on and no lead has an emailVerification block', () => {
        const scan = scanOf([{ email: 'a@b.com' }], [{ email: 'c@d.com' }]);
        expect(() => assertVerificationDataPresent(true, scan)).toThrow(/emailVerification/);
    });

    it('does not throw when flag is off', () => {
        expect(() => assertVerificationDataPresent(false, scanOf([{ email: 'a@b.com' }]))).not.toThrow();
    });

    it('does not throw when flag is off and nothing was scanned', () => {
        expect(() => assertVerificationDataPresent(false, createVerificationDataScan())).not.toThrow();
    });

    it('does not throw when at least one lead has an emailVerification block', () => {
        const scan = scanOf([{ email: 'a@b.com' }], [{ email: 'c@d.com', emailVerification: { result: 'ok' } }]);
        expect(() => assertVerificationDataPresent(true, scan)).not.toThrow();
    });

    it('does not throw when flag is on but no lead has an email (no-results run)', () => {
        expect(() => assertVerificationDataPresent(true, scanOf([], [{ firstName: 'NoEmail', email: ' ' }]))).not.toThrow();
        expect(() => assertVerificationDataPresent(true, createVerificationDataScan())).not.toThrow();
    });
});

describe('observeVerificationData', () => {
    it('accumulates flags across calls and never resets them', () => {
        const scan = createVerificationDataScan();
        observeVerificationData(scan, [{ email: 'a@b.com', emailVerification: { result: 'ok' } }]);
        observeVerificationData(scan, [{ email: ' ' }]);
        expect(scan).toEqual({ anyEmail: true, anyVerification: true });
    });
});
