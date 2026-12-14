import { Actor, log } from 'apify';
import type { ActorOutput, CompanyResult, ContactImportStats, ContactResult, LeadsEnrichmentRow } from './types.js';
import { validateInput, LeadsEnrichmentRowSchema } from './validation.js';
import { buildTargetUrlSet, createDeadSourceTracker, normalizeUrl } from './utils.js';
import { processCompanyLeads, type ContactObservability } from './contacts.js';
import { HubspotAuthError, ensureApifyPropertiesExist, ensureLastEnrichedFieldsProperty, getContactPropertyLabels } from './api.js';
import {
    assertSomeCompaniesMatch,
    assertSomeWritesSucceeded,
    assertVerificationDataPresent,
    createStartUrlScan,
    createVerificationDataScan,
    deriveCompanyStatus,
    observeStartUrl,
    observeVerificationData,
} from './failStates.js';
import { runCompanyImport } from './company.js';

const STATE_KEY = 'MIGRATION_STATE';

interface MigrationState {
    results: CompanyResult[];
    processedIndex: number;
}

// Parses raw leadsEnrichment rows, dropping malformed ones (reported via `onMalformed` when given).
const parseLeadRows = (raw: unknown[], onMalformed?: (message: string) => void): LeadsEnrichmentRow[] => {
    const leads: LeadsEnrichmentRow[] = [];
    for (const row of raw) {
        const parsed = LeadsEnrichmentRowSchema.safeParse(row);
        if (parsed.success) leads.push(parsed.data);
        else onMalformed?.(parsed.error.message);
    }
    return leads;
};

const emptyStats = (rowsTotal = 0, error?: string): ContactImportStats => ({
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    rowsTotal,
    ...(error ? { error } : {}),
});

await Actor.init();

// importMode 'company' has its own self-contained flow; Actor.exit() ends the process
// so the contacts flow below never runs for it.
const rawInput = await Actor.getInput<{ importMode?: string }>();
if (rawInput?.importMode === 'company') {
    await runCompanyImport(rawInput);
    await Actor.exit();
}

const startTime = new Date();

try {
    const input = await Actor.getInput();
    const {
        hubspotAccessToken,
        datasetId,
        companyUrlMapping,
        dataMappings,
        deduplication,
        enrichmentObservability,
        onlyVerifiedEmails,
    } = validateInput(input);

    const cleanedMappings = dataMappings.filter((m) => m.source?.trim() && m.target?.trim());

    const observability: ContactObservability = {};
    if (enrichmentObservability) {
        const { lastEnrichedAtPropertyName, lastEnrichedFieldsPropertyName } = enrichmentObservability;
        if (await ensureApifyPropertiesExist(hubspotAccessToken, lastEnrichedAtPropertyName)) {
            observability.lastEnrichedAtPropertyName = lastEnrichedAtPropertyName;
            log.info(`Enrichment observability enabled: stamping "${lastEnrichedAtPropertyName}" on every contact create/update`);
        }
        if (lastEnrichedFieldsPropertyName
            && await ensureLastEnrichedFieldsProperty(hubspotAccessToken, lastEnrichedFieldsPropertyName)) {
            observability.lastEnrichedFields = {
                propertyName: lastEnrichedFieldsPropertyName,
                labels: await getContactPropertyLabels(hubspotAccessToken),
            };
            log.info(`Enrichment observability enabled: listing written fields in "${lastEnrichedFieldsPropertyName}" on every contact create/update`);
        }
    }

    // Restore state from previous migration if available
    const store = await Actor.openKeyValueStore();
    const savedState = await store.getValue<MigrationState>(STATE_KEY);
    const results: CompanyResult[] = savedState?.results ?? [];
    let startIndex = savedState?.processedIndex ?? 0;

    if (startIndex > 0) {
        log.info(`Resuming from company index ${startIndex} (${results.length} results from previous run)`);
    }

    Actor.on('migrating', async () => {
        log.info('Migration event received, persisting state...');
        await store.setValue(STATE_KEY, { results, processedIndex: startIndex } satisfies MigrationState);
    });

    log.info(`Starting leads-contact import for ${companyUrlMapping.length} companies from dataset ${datasetId}`);

    log.info('Fetching dataset items...');
    const dataset = await Actor.openDataset(datasetId);
    // Memory: only retain the `leadsEnrichment` arrays keyed by normalized URL, and only for
    // this run's target URLs. Enrichment dataset items can carry large payloads (SERP results,
    // scraped HTML, etc.) we never use here; every import batch shares the full enrichment
    // dataset, so retaining unrelated items would scale memory with the whole dataset instead
    // of with the batch. All dataset pages are still scanned; only retention is filtered.
    const leadsByUrl = new Map<string, LeadsEnrichmentRow[]>();
    const targets = buildTargetUrlSet(companyUrlMapping);
    // URLs whose item has no leadsEnrichment array at all (vs an explicit `[]`, which is a valid no-results item).
    const invalidSourceUrls = new Set<string>();
    // Dataset-wide diagnostics: both describe the enrichment run / mapping config rather than this
    // batch's companies, so they are fed rows from EVERY scanned item (target or not) and every
    // batch reaches the same verdict as the pre-batching single run. Only flags/source names are
    // kept, never rows; non-target rows are parsed only while one of the checks is still undecided.
    const verificationScan = createVerificationDataScan();
    // Start-URL format signals for the no-match check; observed on every item, cheap string ops only.
    const startUrlScan = createStartUrlScan();
    const deadSourceTracker = createDeadSourceTracker(cleanedMappings.map((m) => m.source));
    const observeDatasetWide = (leads: LeadsEnrichmentRow[]) => {
        observeVerificationData(verificationScan, leads);
        deadSourceTracker.observe(leads as Record<string, unknown>[]);
    };
    const datasetWideUndecided = () => (onlyVerifiedEmails && !verificationScan.anyVerification) || !deadSourceTracker.settled;
    const PAGE_SIZE = 50;
    let offset = 0;
    let totalItems = 0;
    let scannedItems = 0;

    while (true) {
        const { items } = await dataset.getData({ offset, limit: PAGE_SIZE });
        if (!items || items.length === 0) break;

        for (const item of items) {
            const url = item.originalStartUrl;
            if (typeof url !== 'string' || !url) continue;
            scannedItems++;
            observeStartUrl(startUrlScan, url, targets);
            const key = targets.keyOf(url);
            if (key === null) {
                // Another batch's company: feed the dataset-wide checks, retain nothing.
                if (datasetWideUndecided() && Array.isArray(item.leadsEnrichment)) {
                    observeDatasetWide(parseLeadRows(item.leadsEnrichment));
                }
                continue;
            }
            if (!Array.isArray(item.leadsEnrichment)) invalidSourceUrls.add(key);
            const raw = Array.isArray(item.leadsEnrichment) ? item.leadsEnrichment : [];
            const leads = parseLeadRows(raw, (message) => log.warning(`Skipping malformed leadsEnrichment row — ${message}`));
            observeDatasetWide(leads);
            const existing = leadsByUrl.get(key);
            if (existing) existing.push(...leads);
            else leadsByUrl.set(key, leads);
        }

        totalItems += items.length;
        offset += items.length;
        if (items.length < PAGE_SIZE) break;
    }

    if (totalItems === 0) {
        throw new Error(`Dataset "${datasetId}" is empty. Please provide a dataset with at least one item.`);
    }

    log.info(`Scanned ${scannedItems} dataset items; retained ${leadsByUrl.size} target URLs (${targets.size} requested)`);

    // Per batch (its companies) gated by dataset-wide start-URL signals: a batch whose companies
    // have no URL or no scraped items gets per-company rows; only a start-URL format problem throws.
    assertSomeCompaniesMatch(companyUrlMapping, leadsByUrl, startUrlScan);
    // Dataset-wide (see above): about the enrichment run, identical for every batch.
    assertVerificationDataPresent(onlyVerifiedEmails, verificationScan);

    // With no source whitelist, a typo'd mapping source is silently skipped on every
    // row — surface it once per run rather than per row or per company. Dataset-wide, so a
    // source that only resolves on other batches' companies is not reported as a typo.
    const { deadSources } = deadSourceTracker;
    if (deadSources.length > 0) {
        log.warning(`Mapping sources resolved on no dataset row — check for typos: ${deadSources.map((s) => `"${s}"`).join(', ')}`);
    }

    const unmatchedCompanies: string[] = [];

    for (let i = startIndex; i < companyUrlMapping.length; i++) {
        const { url: companyUrl, companyId } = companyUrlMapping[i];

        let stats: ContactImportStats;
        let status: CompanyResult['status'] = 'imported';
        let contacts: ContactResult[] = [];

        if (!companyUrl?.trim()) {
            log.info(`Skipping company ${companyId}: no company URL provided`);
            stats = emptyStats(0, 'No company URL provided');
            status = 'skipped';
        } else {
            const normalizedCompanyUrl = normalizeUrl(companyUrl);
            const leads = leadsByUrl.get(normalizedCompanyUrl);

            if (!leads) {
                log.warning(`No dataset item found for company ${companyId} (URL: ${companyUrl})`);
                unmatchedCompanies.push(companyUrl);
                stats = emptyStats(0, 'No matching dataset item found');
                status = 'failed';
            } else if (leads.length === 0 && invalidSourceUrls.has(normalizedCompanyUrl)) {
                log.warning(`Company ${companyId}: matched dataset item has no leadsEnrichment array`);
                stats = emptyStats(0, 'Source data invalid: dataset item is missing leadsEnrichment');
                status = 'failed';
            } else {
                if (leads.length === 0) {
                    log.info(`Company ${companyId}: matched item has no leadsEnrichment rows`);
                    stats = emptyStats(0);
                    status = 'imported';
                } else {
                    log.info(`Processing ${leads.length} lead rows for company ${companyId}...`);
                    let processed;
                    try {
                        processed = await processCompanyLeads(hubspotAccessToken, companyId, leads, cleanedMappings, deduplication, observability, onlyVerifiedEmails);
                    } catch (err) {
                        // Persist the contacts already written for this company before the run fails.
                        if (err instanceof HubspotAuthError && err.partial) {
                            const { stats: partialStats, contacts: partialContacts } = err.partial;
                            await Actor.pushData([...partialContacts, {
                                kind: 'company',
                                companyId,
                                companyUrl,
                                status: deriveCompanyStatus(partialStats),
                                ...partialStats,
                            } satisfies CompanyResult]);
                        }
                        throw err;
                    }
                    stats = processed.stats;
                    contacts = processed.contacts;
                    status = deriveCompanyStatus(stats);
                }
            }
        }

        const companyRow: CompanyResult = {
            kind: 'company',
            companyId,
            companyUrl: companyUrl ?? '',
            status,
            ...stats,
        };
        results.push(companyRow);

        // Push the per-contact rows alongside the company-summary row so the dataset
        // is the literal record of the enrichment. We push per-iteration (rather than
        // once at the end) so partial progress survives migration; processedIndex
        // already delimits "everything up to here is in the dataset".
        await Actor.pushData([...contacts, companyRow]);

        startIndex = i + 1;
    }

    const endTime = new Date();
    const duration = (endTime.getTime() - startTime.getTime()) / 1000;

    const totalCreated = results.reduce((sum, r) => sum + r.created, 0);
    const totalUpdated = results.reduce((sum, r) => sum + r.updated, 0);
    const totalSkipped = results.reduce((sum, r) => sum + r.skipped, 0);
    const totalFailed = results.reduce((sum, r) => sum + r.failed, 0);
    const totalRows = results.reduce((sum, r) => sum + r.rowsTotal, 0);

    // Only companies that had lead rows to write can make "all writes failed" true. Rows with no
    // input (no company URL, no matching dataset item, item without leadsEnrichment) carry their
    // own per-company error; counting them would fail a whole import batch whose slice simply had
    // nothing to write (e.g. a batch of URL-less companies) and hide those per-company reasons
    // behind one run-level message.
    const anyCompanyHadError = results.some((r) => r.rowsTotal > 0 && (r.error != null || r.failed > 0));
    assertSomeWritesSucceeded({ totalCreated, totalUpdated, totalFailed, anyCompanyHadError });

    const output: ActorOutput = {
        totalCompanies: companyUrlMapping.length,
        totalCreated,
        totalUpdated,
        totalSkipped,
        totalFailed,
        totalRows,
        unmatchedCompanies,
        results,
        datasetId,
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        duration,
    };

    await Actor.setValue('OUTPUT', output);

    await store.setValue(STATE_KEY, null);

    log.info('Leads-contact import complete!', {
        totalCompanies: companyUrlMapping.length,
        totalCreated,
        totalUpdated,
        totalSkipped,
        totalFailed,
        totalRows,
        unmatchedCount: unmatchedCompanies.length,
        duration,
    });
} catch (err) {
    log.error('Import failed', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
    });
    const errorMessage = err instanceof Error ? err.message : String(err);
    await Actor.fail(errorMessage);
} finally {
    await Actor.exit();
}
