import type { CompanyUrlMapping, ContactImportStats, LeadsEnrichmentRow } from './types.js';
import { isHostLike, normalizeUrl, urlHost, type TargetUrlSet } from './utils.js';

/**
 * Dataset-wide signals about the enrichment items' `originalStartUrl` format, collected over the
 * WHOLE dataset scan. An import batch only knows its own companies, so "no item matched this
 * batch" alone cannot tell a configuration problem from a batch whose companies simply have no
 * scraped items (other batches' items fill the dataset). These two flags can:
 * - `anyHostLikeStartUrl` stays false when no item carries a start URL that looks like a web host
 *   (missing / blank / non-URL `originalStartUrl` on every item) — a format problem for every batch.
 * - `sameHostNonTarget` turns true when an item's host equals one of this batch's company hosts
 *   but its normalized URL is not a target (e.g. `acme.com/contact` vs `acme.com`) — the item
 *   exists for the company, its start URL just does not line up with the company domain.
 */
export interface StartUrlScan {
    anyHostLikeStartUrl: boolean;
    sameHostNonTarget: boolean;
}

export const createStartUrlScan = (): StartUrlScan => ({ anyHostLikeStartUrl: false, sameHostNonTarget: false });

export const observeStartUrl = (scan: StartUrlScan, url: unknown, targets: TargetUrlSet): void => {
    if (typeof url !== 'string' || !url.trim()) return;
    if (!scan.anyHostLikeStartUrl && isHostLike(urlHost(url))) scan.anyHostLikeStartUrl = true;
    if (!scan.sameHostNonTarget && targets.isSameHostNonTarget(url)) scan.sameHostNonTarget = true;
};

/**
 * Fails the run only when "nothing matched" genuinely means the enrichment actor's start URLs do
 * not line up with the company domains. Otherwise the per-company loop reports each company on
 * its own row ("No company URL provided" / "No matching dataset item found"), as the
 * pre-batching single run did for companies without a URL or without scraped items.
 * - No company in the batch has a URL → nothing to match; never a config error.
 * - Some company matched → fine.
 * - Nothing matched → throw only on a dataset-wide format signal (see `StartUrlScan`).
 */
export const assertSomeCompaniesMatch = (
    companyUrlMapping: CompanyUrlMapping[],
    leadsByUrl: Map<string, LeadsEnrichmentRow[]>,
    scan: StartUrlScan,
): void => {
    const withUrl = companyUrlMapping.filter(({ url }) => url?.trim());
    if (withUrl.length === 0) return;
    if (withUrl.some(({ url }) => leadsByUrl.has(normalizeUrl(url!)))) return;
    const startUrlFormatProblem = !scan.anyHostLikeStartUrl || scan.sameHostNonTarget;
    if (!startUrlFormatProblem) return;
    throw new Error(
        `None of the ${companyUrlMapping.length} company URL(s) matched any dataset item. `
        + `Check that the enrichment actor's originalStartUrl matches the config company domains.`,
    );
};

/**
 * Whether any scanned lead carries an email / an `emailVerification` block. Collected over the
 * WHOLE dataset scan (not just the batch's retained leads): missing verification data is a
 * property of the enrichment run, so every import batch must reach the same verdict.
 */
export interface VerificationDataScan {
    anyEmail: boolean;
    anyVerification: boolean;
}

export const createVerificationDataScan = (): VerificationDataScan => ({ anyEmail: false, anyVerification: false });

export const observeVerificationData = (
    scan: VerificationDataScan,
    leads: ReadonlyArray<Pick<LeadsEnrichmentRow, 'email' | 'emailVerification'>>,
): void => {
    for (const lead of leads) {
        if (lead.emailVerification) scan.anyVerification = true;
        if (lead.email?.trim()) scan.anyEmail = true;
    }
};

export const assertVerificationDataPresent = (onlyVerifiedEmails: boolean, scan: VerificationDataScan): void => {
    if (!onlyVerifiedEmails || scan.anyVerification) return;
    // No emails at all means nothing to verify — a no-results run, not a misconfiguration.
    if (!scan.anyEmail) return;
    throw new Error(
        'onlyVerifiedEmails is enabled but no lead in the dataset carries an emailVerification block. '
        + 'The enrichment run was likely produced with email verification disabled '
        + '(verifyLeadsEnrichmentEmails) or by an older actor build. '
        + 'Nothing would be imported.',
    );
};

export const assertSomeWritesSucceeded = (totals: {
    totalCreated: number;
    totalUpdated: number;
    totalFailed: number;
    anyCompanyHadError: boolean;
}): void => {
    const zeroWrites = totals.totalCreated + totals.totalUpdated === 0;
    if (zeroWrites && (totals.anyCompanyHadError || totals.totalFailed > 0)) {
        throw new Error(
            `All lead writes failed. 0 created, 0 updated, ${totals.totalFailed} failed across all companies. `
            + 'See per-company errors in dataset.',
        );
    }
};

export const deriveCompanyStatus = (stats: ContactImportStats): 'imported' | 'failed' => {
    const allFailed = stats.rowsTotal > 0
        && stats.created === 0
        && stats.updated === 0
        && stats.error != null;
    return allFailed ? 'failed' : 'imported';
};
