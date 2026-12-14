import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { log } from 'apify';
import * as api from '../api.js';
import { HubspotAuthError } from '../api.js';

const mocks = vi.hoisted(() => ({
    input: {} as Record<string, unknown>,
    items: [] as Record<string, unknown>[],
    pushed: [] as Record<string, unknown>[],
    output: undefined as unknown,
    savedState: null as unknown,
    fail: vi.fn(),
}));

vi.mock('apify', () => ({
    log: { info: vi.fn(), warning: vi.fn(), error: vi.fn() },
    Actor: {
        init: vi.fn(),
        exit: vi.fn(),
        on: vi.fn(),
        fail: mocks.fail,
        getInput: async () => mocks.input,
        openKeyValueStore: async () => ({ getValue: async () => mocks.savedState, setValue: vi.fn() }),
        openDataset: async () => ({
            getData: async ({ offset }: { offset: number }) => ({ items: offset === 0 ? mocks.items : [] }),
        }),
        pushData: async (rows: Record<string, unknown>[]) => { mocks.pushed.push(...rows); },
        setValue: async (_key: string, value: unknown) => { mocks.output = value; },
    },
}));

let runCount = 0;

const runMain = async (
    companies: { url: string; companyId: string }[],
    items: Record<string, unknown>[],
    inputOverrides: Record<string, unknown> = {},
) => {
    mocks.input = {
        hubspotAccessToken: 'tok',
        datasetId: 'ds1',
        importMode: 'contacts',
        companyUrlMapping: companies,
        dataMappings: [{ source: 'email', target: 'email', overwriteMode: 'overwrite' }],
        ...inputOverrides,
    };
    mocks.items = items;
    // A unique query re-executes main.ts while sharing the (spied) dependency modules.
    runCount++;
    const mainPath = `../main.js?run=${runCount}`;
    await import(/* @vite-ignore */ mainPath);
};

const companyRows = () => mocks.pushed.filter((r) => r.kind === 'company');

beforeEach(() => {
    mocks.pushed = [];
    mocks.output = undefined;
    mocks.savedState = null;
    mocks.fail.mockReset();
    vi.mocked(log.info).mockClear();
    vi.mocked(log.warning).mockClear();
    vi.spyOn(api, 'searchContactByEmail').mockResolvedValue(null);
    vi.spyOn(api, 'createContact').mockResolvedValue('c-new');
    vi.spyOn(api, 'associateContactToCompany').mockResolvedValue(undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('main', () => {
    it('treats an explicit empty leadsEnrichment as a valid all-zero row and a missing one as a source error', async () => {
        await runMain(
            [{ url: 'a.com', companyId: '1' }, { url: 'b.com', companyId: '2' }, { url: 'c.com', companyId: '3' }],
            [
                { originalStartUrl: 'https://a.com', leadsEnrichment: [] },
                { originalStartUrl: 'https://b.com' },
                { originalStartUrl: 'https://c.com', leadsEnrichment: [{ email: 'x@c.com' }] },
            ],
        );
        expect(mocks.fail).not.toHaveBeenCalled();
        const [a, b, c] = companyRows();
        expect(a).toMatchObject({ companyId: '1', status: 'imported', created: 0, updated: 0, skipped: 0, failed: 0 });
        expect(a.error).toBeUndefined();
        expect(b).toMatchObject({ companyId: '2', status: 'failed', failed: 0 });
        expect(b.error).toMatch(/missing leadsEnrichment/);
        expect(c).toMatchObject({ companyId: '3', created: 1 });
        expect(mocks.output).toMatchObject({ totalCreated: 1, totalFailed: 0 });
    });

    it('succeeds as no-results when every matched item has an empty leadsEnrichment', async () => {
        await runMain([{ url: 'a.com', companyId: '1' }], [{ originalStartUrl: 'https://a.com', leadsEnrichment: [] }]);
        expect(mocks.fail).not.toHaveBeenCalled();
        expect(mocks.output).toMatchObject({ totalCreated: 0, totalUpdated: 0, totalSkipped: 0, totalFailed: 0 });
    });

    it('pushes partial contacts and the company row before failing on an auth error', async () => {
        vi.mocked(api.searchContactByEmail)
            .mockResolvedValueOnce(null)
            .mockRejectedValueOnce(new HubspotAuthError('/search', 'invalid token'));
        await runMain(
            [{ url: 'a.com', companyId: '1' }, { url: 'b.com', companyId: '2' }],
            [
                { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }, { email: 'y@a.com' }] },
                { originalStartUrl: 'https://b.com', leadsEnrichment: [{ email: 'z@b.com' }] },
            ],
        );
        expect(mocks.fail).toHaveBeenCalledWith(expect.stringContaining('401'));
        expect(mocks.pushed.map((r) => r.kind)).toEqual(['contact', 'contact', 'company']);
        expect(companyRows()[0]).toMatchObject({ companyId: '1', created: 1, failed: 1 });
        expect(companyRows()[0].error).toContain('401');
    });

    describe('target-URL retention', () => {
        const unrelatedItems = (count: number) =>
            Array.from({ length: count }, (_, i) => ({
                originalStartUrl: `https://unrelated-${i}.example`,
                leadsEnrichment: [{ email: `lead${i}@unrelated-${i}.example` }],
            }));

        it('retains only target URLs from a dataset with thousands of unrelated items', async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }, { url: 'b.com', companyId: '2' }],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
                    ...unrelatedItems(5000),
                    { originalStartUrl: 'https://b.com', leadsEnrichment: [{ email: 'y@b.com' }] },
                ],
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(companyRows().map((r) => r.companyId)).toEqual(['1', '2']);
            expect(companyRows().every((r) => r.status === 'imported' && r.created === 1)).toBe(true);
            // Unrelated items are never turned into per-company or per-contact rows.
            expect(mocks.pushed.filter((r) => r.kind === 'contact').map((r) => r.identifier)).toEqual([
                'x@a.com',
                'y@b.com',
            ]);
            expect(mocks.output).toMatchObject({ totalCompanies: 2, totalCreated: 2, unmatchedCompanies: [] });
            expect(vi.mocked(log.info).mock.calls.flat()).toContain(
                'Scanned 5002 dataset items; retained 2 target URLs (2 requested)',
            );
        });

        it('matches targets across protocol, www, host case, trailing slash and whitespace variants', async () => {
            await runMain(
                [
                    { url: 'http://WWW.Acme.com/', companyId: '1' },
                    { url: '  https://acme.com  ', companyId: '2' },
                ],
                [{ originalStartUrl: 'HTTPS://ACME.com//', leadsEnrichment: [{ email: 'x@acme.com' }] }],
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(companyRows().map((r) => r.companyId)).toEqual(['1', '2']);
            expect(companyRows().every((r) => r.status === 'imported' && r.created === 1)).toBe(true);
            expect(mocks.output).toMatchObject({ totalCreated: 2, unmatchedCompanies: [] });
        });

        it('keeps the failed unmatched outcome for a target with no dataset item', async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }, { url: 'missing.com', companyId: '2' }],
                [{ originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] }],
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            const [a, missing] = companyRows();
            expect(a).toMatchObject({ companyId: '1', status: 'imported' });
            expect(missing).toMatchObject({
                companyId: '2',
                status: 'failed',
                error: 'No matching dataset item found',
            });
            expect(mocks.output).toMatchObject({ unmatchedCompanies: ['missing.com'] });
        });

        it('retains nothing when no mapping entry has a URL and reports each company as skipped', async () => {
            await runMain(
                [{ url: '', companyId: '1' }],
                [{ originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] }],
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(mocks.pushed).toEqual([expect.objectContaining({ companyId: '1', status: 'skipped', error: 'No company URL provided' })]);
        });

        it('behaves identically when the mapping targets every dataset URL', async () => {
            await runMain(
                [
                    { url: 'https://a.com', companyId: '1' },
                    { url: 'b.com', companyId: '2' },
                    { url: 'c.com', companyId: '3' },
                ],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [] },
                    { originalStartUrl: 'http://www.b.com/', leadsEnrichment: [{ email: 'x@b.com' }] },
                    { originalStartUrl: 'c.com', leadsEnrichment: [{ email: 'y@c.com' }, { email: 'z@c.com' }] },
                ],
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            const [a, b, c] = companyRows();
            expect(a).toMatchObject({ companyId: '1', status: 'imported', rowsTotal: 0 });
            expect(b).toMatchObject({ companyId: '2', status: 'imported', created: 1 });
            expect(c).toMatchObject({ companyId: '3', status: 'imported', created: 2 });
            expect(mocks.output).toMatchObject({ totalCompanies: 3, totalCreated: 3, unmatchedCompanies: [] });
        });

        it('resumes from migration state while still filtering retention', async () => {
            mocks.savedState = {
                results: [{
                    kind: 'company',
                    companyId: '1',
                    companyUrl: 'a.com',
                    status: 'imported',
                    created: 1,
                    updated: 0,
                    skipped: 0,
                    failed: 0,
                    rowsTotal: 1,
                }],
                processedIndex: 1,
            };
            await runMain(
                [{ url: 'a.com', companyId: '1' }, { url: 'b.com', companyId: '2' }],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
                    { originalStartUrl: 'https://unrelated.example', leadsEnrichment: [{ email: 'u@unrelated.example' }] },
                    { originalStartUrl: 'https://b.com', leadsEnrichment: [{ email: 'y@b.com' }] },
                ],
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(companyRows().map((r) => r.companyId)).toEqual(['2']);
            const output = mocks.output as { results: Record<string, unknown>[]; totalCompanies: number; totalCreated: number; totalRows: number };
            expect(output.results[0]).toMatchObject({ companyId: '1', created: 1 });
            expect(output).toMatchObject({ totalCompanies: 2, totalCreated: 2, totalRows: 2 });
        });
    });
    describe('no-match check across import batches', () => {
        const otherBatchItems = [
            { originalStartUrl: 'https://other-1.com', leadsEnrichment: [{ email: 'a@other-1.com' }] },
            { originalStartUrl: 'https://other-2.com', leadsEnrichment: [{ email: 'b@other-2.com' }] },
        ];

        it('reports a URL-less batch per company ("No company URL provided") without failing the run', async () => {
            const companies = Array.from({ length: 3 }, (_, i) => ({ url: '', companyId: String(i + 1) }));
            await runMain(companies, otherBatchItems);
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(companyRows()).toHaveLength(3);
            expect(companyRows().every((r) => r.status === 'skipped' && r.error === 'No company URL provided')).toBe(true);
            expect(mocks.pushed.some((r) => r.kind === 'contact')).toBe(false);
            expect(mocks.output).toMatchObject({ totalCompanies: 3, totalCreated: 0, unmatchedCompanies: [] });
        });

        it("reports a batch whose companies have no scraped items per company while other batches' items exist", async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }, { url: '', companyId: '2' }, { url: 'b.com', companyId: '3' }],
                otherBatchItems,
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            const [a, blank, b] = companyRows();
            expect(a).toMatchObject({ companyId: '1', status: 'failed', error: 'No matching dataset item found' });
            expect(blank).toMatchObject({ companyId: '2', status: 'skipped', error: 'No company URL provided' });
            expect(b).toMatchObject({ companyId: '3', status: 'failed', error: 'No matching dataset item found' });
            expect(mocks.pushed.some((r) => r.kind === 'contact')).toBe(false);
            expect(mocks.output).toMatchObject({ totalCompanies: 3, unmatchedCompanies: ['a.com', 'b.com'] });
        });

        it('still fails with "All lead writes failed" when the only company with leads had every write fail', async () => {
            vi.mocked(api.createContact).mockRejectedValue(new Error('boom'));
            await runMain([{ url: 'a.com', companyId: '1' }, { url: '', companyId: '2' }], [
                { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
            ]);
            expect(mocks.fail).toHaveBeenCalledWith(expect.stringContaining('All lead writes failed'));
            expect(companyRows().map((r) => r.companyId)).toEqual(['1', '2']);
        });

        it("still fails the run when the items' start URLs line up with the company hosts but not their URLs", async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }, { url: 'b.com', companyId: '2' }],
                [
                    { originalStartUrl: 'https://a.com/contact', leadsEnrichment: [{ email: 'x@a.com' }] },
                    { originalStartUrl: 'https://www.b.com/about-us', leadsEnrichment: [{ email: 'y@b.com' }] },
                ],
            );
            expect(mocks.fail).toHaveBeenCalledWith(
                "None of the 2 company URL(s) matched any dataset item. Check that the enrichment actor's originalStartUrl matches the config company domains.",
            );
            expect(mocks.pushed).toEqual([]);
        });

        it('still fails the run when no dataset item carries a usable originalStartUrl', async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }],
                [
                    { startUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
                    { originalStartUrl: 'Acme Inc', leadsEnrichment: [{ email: 'y@a.com' }] },
                ],
            );
            expect(mocks.fail).toHaveBeenCalledWith(expect.stringContaining('None of the 1 company URL(s) matched'));
            expect(mocks.pushed).toEqual([]);
        });
    });
    describe('dataset-wide checks across import batches', () => {
        const verified = { result: 'ok' };
        const failMessages = () => mocks.fail.mock.calls.map((c) => String(c[0]));
        const deadSourceWarnings = () =>
            vi.mocked(log.warning).mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('Mapping sources resolved on no dataset row'));

        it("does not fail a batch whose own leads lack emailVerification when another company's leads have it", async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
                    { originalStartUrl: 'https://other.com', leadsEnrichment: [{ email: 'y@other.com', emailVerification: verified }] },
                ],
                { onlyVerifiedEmails: true },
            );
            expect(failMessages().some((m) => m.includes('emailVerification'))).toBe(false);
            expect(companyRows().map((r) => r.companyId)).toEqual(['1']);
            // Nothing from the other company is retained or written.
            expect(mocks.pushed.some((r) => r.identifier === 'y@other.com')).toBe(false);
        });

        it('still fails when no lead anywhere in the dataset carries emailVerification', async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
                    { originalStartUrl: 'https://other.com', leadsEnrichment: [{ email: 'y@other.com' }] },
                ],
                { onlyVerifiedEmails: true },
            );
            expect(mocks.fail).toHaveBeenCalledWith(expect.stringContaining('no lead in the dataset carries an emailVerification block'));
            expect(mocks.pushed).toEqual([]);
        });

        it('fails a batch with no emails of its own when other companies have unverified emails, as the single run did', async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [] },
                    { originalStartUrl: 'https://other.com', leadsEnrichment: [{ email: 'y@other.com' }] },
                ],
                { onlyVerifiedEmails: true },
            );
            expect(mocks.fail).toHaveBeenCalledWith(expect.stringContaining('emailVerification'));
        });

        it('does not report a mapping source as dead when it resolves only on another batch\'s rows', async () => {
            await runMain(
                [{ url: 'a.com', companyId: '1' }],
                [
                    { originalStartUrl: 'https://a.com', leadsEnrichment: [{ email: 'x@a.com' }] },
                    { originalStartUrl: 'https://other.com', leadsEnrichment: [{ email: 'y@other.com', jobTitle: 'CEO' }] },
                ],
                {
                    dataMappings: [
                        { source: 'email', target: 'email', overwriteMode: 'overwrite' },
                        { source: 'jobTitle', target: 'jobtitle', overwriteMode: 'overwrite' },
                        { source: 'jobTilte', target: 'jobtitle', overwriteMode: 'overwrite' },
                    ],
                },
            );
            expect(mocks.fail).not.toHaveBeenCalled();
            expect(deadSourceWarnings()).toEqual(['Mapping sources resolved on no dataset row — check for typos: "jobTilte"']);
        });
    });
});
