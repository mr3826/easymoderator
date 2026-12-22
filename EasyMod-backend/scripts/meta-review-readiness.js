'use strict';

/**
 * Deterministic, offline Meta App Review readiness checker (M03).
 *
 * Evaluates a readiness bundle produced by the release coordinator. It never
 * calls Meta, never reads secrets and never elevates a synthetic fixture into a
 * live GO: synthetic bundles can only pass as the explicitly labelled
 * "SYNTHETIC ONLY" fixture check. A real bundle is META_REVIEW_GO only when
 * every required proof is present, current, for the same parent app and build,
 * and consistent with the declared verdict.
 *
 * Usage:
 *   node scripts/meta-review-readiness.js --bundle <readiness.json> \
 *     [--now <ISO-8601>] [--fixture-check]
 */

const fs = require('fs');
const path = require('path');

const REQUIRED_BUNDLE_FILES = Object.freeze([
    '00-decision.md',
    '01-permissions.md',
    '02-isolation.md',
    '03-scenarios.md',
    '04-submission-copy.md',
    '05-reviewer-steps.md',
    '06-recordings.md',
    '07-verification.md',
    'readiness.json',
]);

const LIVE_VERDICTS = Object.freeze(['META_REVIEW_GO', 'META_REVIEW_BLOCKED', 'META_REVIEW_NOT_REQUIRED']);
const ALLOWED_NEW_PERMISSIONS = Object.freeze(['business_management', 'pages_read_engagement']);
const BASELINE_PERMISSIONS = Object.freeze(['pages_show_list', 'pages_messaging', 'pages_manage_metadata']);
const PERMISSION_PREREQUISITES = Object.freeze({
    business_management: ['pages_show_list', 'pages_read_engagement'],
    pages_read_engagement: ['pages_show_list'],
});
const REQUIRED_PERMISSION_FIELDS = Object.freeze([
    'appAccessTier', 'reviewState', 'prerequisites', 'allowedUseFit', 'loginConfiguration',
    'grantOnToken', 'granularAssetRestrictions', 'pageTasks', 'endpoint', 'fields', 'tokenClass',
    'userAction', 'returnedData', 'visibleResult', 'retention', 'deletion', 'negativeBehavior', 'verdict',
]);
const REQUIRED_COPY_FIELDS = Object.freeze([
    'merchantProblem', 'action', 'necessity', 'data', 'benefit', 'retention', 'deletion', 'fallback',
]);
const DISPOSITIONS = Object.freeze([
    'included', 'dependency-exemption-documented', 'not-required-documented',
]);
const DRAFT_STATES = Object.freeze(['prepared', 'unpopulated', 'incomplete']);

const DEFAULT_LIMITS = Object.freeze({
    maxBundleAgeDays: 7,
    maxCallAgeDays: 30,
    maxRecordingAgeDays: 30,
    futureSkewMs: 5 * 60 * 1000,
});

const DAY_MS = 24 * 60 * 60 * 1000;

function parseTime(value) {
    if (value === null || value === undefined || value === '') return null;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? null : time;
}

function nonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function nonEmptyArray(value) {
    return Array.isArray(value) && value.length > 0;
}

function isHttpsUrl(value) {
    if (!nonEmptyString(value)) return false;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password;
    } catch (_) {
        return false;
    }
}

function evaluateReadiness(bundle, options = {}) {
    const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    const nowTime = parseTime(options.now) ?? Date.now();
    const issues = [];
    const add = (code, field, message) => issues.push({ code, field, message });

    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
        return {
            ok: false,
            label: null,
            evidenceSource: null,
            computedVerdict: 'META_REVIEW_BLOCKED',
            declaredVerdict: null,
            consistent: false,
            issues: [{ code: 'INVALID_BUNDLE', field: '$', message: 'readiness bundle is not an object' }],
            manualReviewRequired: [],
            checkedAt: new Date(nowTime).toISOString(),
        };
    }

    const synthetic = bundle.evidenceSource !== 'live';
    const label = typeof bundle.label === 'string' ? bundle.label : null;
    const declaredVerdict = typeof bundle.declaredVerdict === 'string' ? bundle.declaredVerdict : null;
    const manualReviewRequired = [];

    if (bundle.kind !== 'meta-review-readiness') {
        add('INVALID_BUNDLE', 'kind', 'bundle kind must be meta-review-readiness');
    }
    if (bundle.schemaVersion !== 1) {
        add('INVALID_BUNDLE', 'schemaVersion', 'unsupported schema version');
    }

    if (synthetic) {
        if (label !== 'SYNTHETIC ONLY') {
            add('SYNTHETIC_LABEL_MISSING', 'label', 'non-live bundles must be labelled SYNTHETIC ONLY');
        }
        if (declaredVerdict !== 'SYNTHETIC_ONLY') {
            add('INVALID_VERDICT', 'declaredVerdict', 'synthetic bundle must declare SYNTHETIC_ONLY');
        }
    } else {
        if (typeof declaredVerdict === 'string' && /conditional/i.test(declaredVerdict)) {
            add('CONDITIONAL_VERDICT_FORBIDDEN', 'declaredVerdict', 'conditional verdicts are not allowed');
        }
        if (!LIVE_VERDICTS.includes(declaredVerdict)) {
            add('INVALID_VERDICT', 'declaredVerdict', 'declared verdict must be one of META_REVIEW_GO|META_REVIEW_BLOCKED|META_REVIEW_NOT_REQUIRED');
        }
    }

    const checkedAt = parseTime(bundle.checkedAt);
    const expiresAt = parseTime(bundle.expiresAt);
    if (checkedAt === null) add('MISSING_REQUIRED_FIELD', 'checkedAt', 'checkedAt must be an ISO-8601 time');
    if (expiresAt === null) add('MISSING_REQUIRED_FIELD', 'expiresAt', 'expiresAt must be an ISO-8601 time');
    if (checkedAt !== null) {
        if (nowTime - checkedAt > limits.maxBundleAgeDays * DAY_MS) {
            add('EXPIRED_EVIDENCE', 'checkedAt', `bundle is older than ${limits.maxBundleAgeDays} days`);
        }
        if (checkedAt > nowTime + limits.futureSkewMs) {
            add('INVALID_EVIDENCE_TIME', 'checkedAt', 'bundle checkedAt is in the future');
        }
    }
    if (expiresAt !== null && nowTime > expiresAt) {
        add('EXPIRED_EVIDENCE', 'expiresAt', 'bundle evidence expired');
    }

    const app = bundle.submissionApp || {};
    if (!nonEmptyString(app.alias)) add('WRONG_APP', 'submissionApp.alias', 'submission app alias is required');
    if (!nonEmptyString(app.parentAppAlias)) add('WRONG_APP', 'submissionApp.parentAppAlias', 'parent app alias is required');
    if (app.isTestApp === true) add('WRONG_APP', 'submissionApp.isTestApp', 'submission must be the parent app, not the TestApp');
    if (nonEmptyString(app.alias) && nonEmptyString(app.parentAppAlias) && app.alias !== app.parentAppAlias) {
        add('WRONG_APP', 'submissionApp.alias', 'submission app alias must equal the parent app alias');
    }

    const testedSha = typeof bundle.testedSha === 'string' ? bundle.testedSha : '';
    if (!nonEmptyString(testedSha)) add('MISMATCHED_SHA', 'testedSha', 'tested SHA is required');

    const reviewEnv = bundle.reviewEnvironment || {};
    if (nonEmptyString(testedSha) && nonEmptyString(reviewEnv.buildSha) && reviewEnv.buildSha !== testedSha) {
        add('MISMATCHED_SHA', 'reviewEnvironment.buildSha', 'review environment build SHA does not match tested SHA');
    }
    if (nonEmptyString(testedSha) && !nonEmptyString(reviewEnv.buildSha)) {
        add('INACCESSIBLE_REVIEWER_FLOW', 'reviewEnvironment.buildSha', 'review environment build SHA is required');
    }

    // Files and evidence references -------------------------------------------------
    const bundleDir = options.bundleDir || null;
    if (bundleDir) {
        for (const file of REQUIRED_BUNDLE_FILES) {
            const full = path.join(bundleDir, file);
            let stat = null;
            try {
                stat = fs.statSync(full);
            } catch (_) {
                stat = null;
            }
            if (!stat || !stat.isFile() || stat.size === 0) {
                add('MISSING_FILE', `files.${file}`, `${file} is missing or empty in the bundle directory`);
            }
        }
    }

    const evidence = bundle.evidence || {};
    const entries = Array.isArray(evidence.entries) ? evidence.entries : [];
    if (!synthetic && entries.length === 0) {
        add('MISSING_LIVE_EVIDENCE', 'evidence.entries', 'a live bundle requires resolvable live evidence entries');
    }
    if (evidence.privateVerificationProcess !== undefined && evidence.privateVerificationProcess !== 'approved') {
        add('UNRESOLVED_PRIVATE_EVIDENCE', 'evidence.privateVerificationProcess', 'private verification process is not approved');
    }
    for (const [index, entry] of entries.entries()) {
        const field = `evidence.entries[${index}]`;
        if (!entry || typeof entry !== 'object') {
            add('MISSING_EVIDENCE_REF', field, 'evidence entry is not an object');
            continue;
        }
        if (!nonEmptyString(entry.ref)) add('MISSING_EVIDENCE_REF', `${field}.ref`, 'evidence reference is required');
        if (!nonEmptyString(entry.kind)) add('MISSING_REQUIRED_FIELD', `${field}.kind`, 'evidence kind is required');
        if (entry.source !== 'live' && entry.source !== 'synthetic') {
            add('MISSING_EVIDENCE_REF', `${field}.source`, 'evidence source must be live or synthetic');
        }
        if (!synthetic && entry.source !== 'live') {
            add('SYNTHETIC_EVIDENCE_NOT_LIVE', `${field}.source`, 'live bundle cannot rely on synthetic evidence');
        }
        if (synthetic && entry.source === 'live') {
            add('SYNTHETIC_LABEL_MISSING', `${field}.source`, 'synthetic fixture must label its evidence synthetic');
        }
        if (nonEmptyString(app.alias) && nonEmptyString(entry.appAlias) && entry.appAlias !== app.alias) {
            add('WRONG_APP', `${field}.appAlias`, 'evidence app alias does not match the submission app');
        }
        if (!nonEmptyString(entry.appAlias)) add('WRONG_APP', `${field}.appAlias`, 'evidence app alias is required');
        if (!nonEmptyString(entry.sha)) add('MISMATCHED_SHA', `${field}.sha`, 'evidence SHA is required');
        if (nonEmptyString(testedSha) && nonEmptyString(entry.sha) && entry.sha !== testedSha) {
            add('MISMATCHED_SHA', `${field}.sha`, 'evidence SHA does not match tested SHA');
        }
        const entryCheckedAt = parseTime(entry.checkedAt);
        const entryExpiresAt = parseTime(entry.expiresAt);
        if (entryCheckedAt === null) add('MISSING_REQUIRED_FIELD', `${field}.checkedAt`, 'evidence checkedAt is required');
        if (entryExpiresAt === null) {
            add('MISSING_REQUIRED_FIELD', `${field}.expiresAt`, 'evidence expiresAt is required');
        } else if (nowTime > entryExpiresAt) {
            add('EXPIRED_EVIDENCE', `${field}.expiresAt`, 'evidence entry expired');
        }
        if (nonEmptyString(entry.ref)) {
            if (entry.ref.startsWith('private:')) {
                manualReviewRequired.push(entry.ref);
                if (evidence.privateVerificationProcess !== 'approved') {
                    add('UNRESOLVED_PRIVATE_EVIDENCE', `${field}.ref`, 'private evidence requires an approved private verification process');
                }
            } else if (!entry.ref.includes(':')) {
                const candidate = bundleDir ? path.resolve(bundleDir, entry.ref) : null;
                if (!bundleDir || !fs.existsSync(candidate)) {
                    add('MISSING_EVIDENCE_REF', `${field}.ref`, 'evidence reference file does not resolve inside the bundle');
                }
            } else if (!entry.ref.startsWith('synthetic:') && !synthetic) {
                add('UNRESOLVED_PRIVATE_EVIDENCE', `${field}.ref`, 'unsupported evidence reference scheme');
            }
        }
    }

    // Baseline + decision prerequisites --------------------------------------------
    const baseline = bundle.baseline || {};
    if (!Array.isArray(baseline.permissions)
        || !BASELINE_PERMISSIONS.every((permission) => baseline.permissions.includes(permission))) {
        add('MISSING_PREREQUISITE', 'baseline.permissions', 'approved baseline permissions must be preserved');
    }
    if (baseline.verified !== true) add('MISSING_PREREQUISITE', 'baseline.verified', 'baseline behavior is not verified');
    if (baseline.liveRuntimeVerified !== true) {
        add('MISSING_PREREQUISITE', 'baseline.liveRuntimeVerified', 'fresh live baseline runtime verification is missing');
    }

    const decisions = bundle.decisions || {};
    if (decisions.portfolioObjectiveCovered !== true) {
        add('UNRESOLVED_PREREQUISITE', 'decisions.portfolioObjectiveCovered', 'the portfolio objective is not shown to be covered');
    }
    if (decisions.dependencyDecisionSettled !== true) {
        add('UNRESOLVED_PREREQUISITE', 'decisions.dependencyDecisionSettled', 'dependency decision for pages_read_engagement is unsettled');
    }
    if (!DISPOSITIONS.includes(decisions.pagesReadEngagementDisposition)) {
        add('UNRESOLVED_PREREQUISITE', 'decisions.pagesReadEngagementDisposition', 'pages_read_engagement disposition is missing or invalid');
    }
    if (decisions.recordingMismatchResolved !== true) {
        add('UNRESOLVED_PREREQUISITE', 'decisions.recordingMismatchResolved', 'business_management screencast mismatch is unresolved');
    }
    if (decisions.allowedUseConfirmed !== true) {
        add('UNRESOLVED_PREREQUISITE', 'decisions.allowedUseConfirmed', 'allowed-use fit is not confirmed from official guidance');
    }

    // Permissions -------------------------------------------------------------------
    const permissions = Array.isArray(bundle.permissions) ? bundle.permissions : [];
    const requested = permissions.filter((p) => p && p.requested !== false && nonEmptyString(p.name));
    if (requested.length === 0) {
        add('UNAPPROVED_SCOPE', 'permissions', 'a named nonempty new-permission set is required');
    }
    const requestedNames = requested.map((p) => p.name);
    for (const name of requestedNames) {
        if (!ALLOWED_NEW_PERMISSIONS.includes(name)) {
            add('UNAPPROVED_SCOPE', 'permissions', `permission ${name} is outside the authorized M03 scope`);
        }
    }
    if (!synthetic) {
        if (decisions.pagesReadEngagementDisposition === 'included' && !requestedNames.includes('pages_read_engagement')) {
            add('UNRESOLVED_PREREQUISITE', 'decisions.pagesReadEngagementDisposition', 'included disposition requires pages_read_engagement in the requested set');
        }
        if (requestedNames.includes('pages_read_engagement') && decisions.pagesReadEngagementDisposition !== 'included') {
            add('UNRESOLVED_PREREQUISITE', 'decisions.pagesReadEngagementDisposition', 'requested pages_read_engagement must use the included disposition');
        }
    }

    const copyByPermission = bundle.submissionCopy && typeof bundle.submissionCopy === 'object'
        ? bundle.submissionCopy : {};
    for (const permission of requested) {
        const field = `permissions.${permission.name}`;
        for (const key of REQUIRED_PERMISSION_FIELDS) {
            const value = permission[key];
            const missing = key === 'prerequisites' ? !nonEmptyArray(value) : !nonEmptyString(value) && typeof value !== 'boolean';
            if (value === undefined || value === null || value === '' || missing) {
                add('MISSING_PREREQUISITE', `${field}.${key}`, `${key} is required in the permission decision row`);
            }
        }
        const requiredPrereqs = PERMISSION_PREREQUISITES[permission.name] || [];
        for (const prereq of requiredPrereqs) {
            if (!Array.isArray(permission.prerequisites) || !permission.prerequisites.includes(prereq)) {
                add('MISSING_PREREQUISITE', `${field}.prerequisites`, `${permission.name} requires documented prerequisite ${prereq}`);
            }
        }
        if (permission.grantVerified !== true) {
            add('MISSING_PREREQUISITE', `${field}.grantVerified`, 'grant on the actual token is not verified');
        }

        const callAt = parseTime(permission.lastSuccessfulCallAt);
        if (permission.callCredited !== true) {
            add('MISSING_CREDITED_CALL', `${field}.callCredited`, 'no successful, attributed API call is credited for this permission');
        }
        if (callAt === null) {
            add('MISSING_CREDITED_CALL', `${field}.lastSuccessfulCallAt`, 'last successful call time is required');
        } else {
            if (nowTime - callAt > limits.maxCallAgeDays * DAY_MS) {
                add('EXPIRED_EVIDENCE', `${field}.lastSuccessfulCallAt`, `successful call is older than ${limits.maxCallAgeDays} days`);
            }
            if (callAt > nowTime + limits.futureSkewMs) {
                add('INVALID_EVIDENCE_TIME', `${field}.lastSuccessfulCallAt`, 'successful call time is in the future');
            }
        }
        const attribution = permission.callAttribution || {};
        if (attribution.appAlias !== app.alias || !nonEmptyString(attribution.appAlias)) {
            add('WRONG_APP', `${field}.callAttribution.appAlias`, 'call attribution app does not match the submission app');
        }
        if (!nonEmptyString(attribution.businessOutcome)) {
            add('MISSING_CREDITED_CALL', `${field}.callAttribution.businessOutcome`, 'business outcome of the call is missing');
        }
        if (!nonEmptyString(attribution.sanitizedProofRef)) {
            add('MISSING_CREDITED_CALL', `${field}.callAttribution.sanitizedProofRef`, 'sanitized proof reference is missing');
        }
        if (!nonEmptyString(permission.evidenceRef)) {
            add('MISSING_PREREQUISITE', `${field}.evidenceRef`, 'permission evidence reference is missing');
        }

        const recording = permission.recording || {};
        const recordingAt = parseTime(recording.recordedAt);
        const recordingPresent = nonEmptyString(recording.ref) && recordingAt !== null;
        if (!recordingPresent) {
            add('ABSENT_RECORDING', `${field}.recording`, 'a live recording is required for this permission');
        } else {
            const expectedRecordingSource = synthetic ? 'synthetic' : 'live';
            if (recording.source !== expectedRecordingSource) {
                add('ABSENT_RECORDING', `${field}.recording.source`, 'recording must be a live capture, not synthetic or stitched');
            }
            if (recording.redactionQa !== true) {
                add('ABSENT_RECORDING', `${field}.recording.redactionQa`, 'recording redaction QA is not complete');
            }
            if (recording.coversPermission !== true) {
                add('ABSENT_RECORDING', `${field}.recording.coversPermission`, 'recording does not cover this permission');
            }
            if (!nonEmptyString(recording.environment)) {
                add('ABSENT_RECORDING', `${field}.recording.environment`, 'recording environment is required');
            }
            if (recording.appAlias !== app.alias) {
                add('WRONG_APP', `${field}.recording.appAlias`, 'recording app does not match the submission app');
            }
            if (nowTime - recordingAt > limits.maxRecordingAgeDays * DAY_MS) {
                add('EXPIRED_EVIDENCE', `${field}.recording.recordedAt`, `recording is older than ${limits.maxRecordingAgeDays} days`);
            }
            if (recordingAt > nowTime + limits.futureSkewMs) {
                add('INVALID_EVIDENCE_TIME', `${field}.recording.recordedAt`, 'recording time is in the future');
            }
        }

        const copy = copyByPermission[permission.name];
        if (!copy || typeof copy !== 'object') {
            add('MISSING_SUBMISSION_COPY', `submissionCopy.${permission.name}`, 'paste-ready submission copy is missing');
        } else {
            for (const key of REQUIRED_COPY_FIELDS) {
                if (!nonEmptyString(copy[key])) {
                    add('MISSING_SUBMISSION_COPY', `submissionCopy.${permission.name}.${key}`, 'submission copy field is required');
                }
            }
        }
    }

    // Dashboard and compliance ------------------------------------------------------
    const dashboard = bundle.dashboard || {};
    if (nonEmptyString(app.alias) && dashboard.parentAppAlias !== app.alias) {
        add('WRONG_APP', 'dashboard.parentAppAlias', 'dashboard parent app does not match the submission app');
    }
    for (const [key, message] of [
        ['requirementsReconciled', 'current submission requirements have not been reconciled'],
        ['canSubmit', 'dashboard reports the submission cannot be sent'],
        ['contactEmailVerified', 'contact email verification is not resolved'],
        ['dataDeletionMechanismVerified', 'data deletion mechanism is not verified'],
        ['screencastRequirementsReconciled', 'screencast requirements have not been reconciled'],
        ['dataHandlingAnswersComplete', 'data handling answers are incomplete'],
        ['basicSettingsVerified', 'basic settings are not verified'],
    ]) {
        if (dashboard[key] !== true) add('MISSING_PREREQUISITE', `dashboard.${key}`, message);
    }
    if (!isHttpsUrl(dashboard.privacyPolicyUrl)) {
        add('MISSING_PREREQUISITE', 'dashboard.privacyPolicyUrl', 'a public HTTPS privacy policy URL is required');
    }
    if (!DRAFT_STATES.includes(dashboard.draftState)) {
        add('MISSING_PREREQUISITE', 'dashboard.draftState', 'dashboard draft state must be prepared, unpopulated or incomplete');
    }
    if (dashboard.submittedByAgent === true) {
        add('UNAPPROVED_SUBMISSION', 'dashboard.submittedByAgent', 'the agent must not submit App Review');
    }

    // Reviewer environment ----------------------------------------------------------
    if (reviewEnv.exists !== true || reviewEnv.accessibleFromCleanSession !== true) {
        add('INACCESSIBLE_REVIEWER_FLOW', 'reviewEnvironment', 'no accessible reviewer environment exists');
    }
    if (!isHttpsUrl(reviewEnv.url)) {
        add('INACCESSIBLE_REVIEWER_FLOW', 'reviewEnvironment.url', 'an HTTPS reviewer entry URL is required');
    }
    if (requestedNames.includes('business_management') && reviewEnv.portfolioGateEnabled !== true) {
        add('INACCESSIBLE_REVIEWER_FLOW', 'reviewEnvironment.portfolioGateEnabled', 'portfolio discovery is not enabled in the reviewer environment');
    }
    if (reviewEnv.productionGateUnchanged !== true) {
        add('UNAPPROVED_PRODUCTION_CHANGE', 'reviewEnvironment.productionGateUnchanged', 'production gates must remain unchanged');
    }
    const rehearsal = bundle.reviewerRehearsal || {};
    if (rehearsal.passed !== true || rehearsal.freshSession !== true || !nonEmptyString(rehearsal.stepsRef)) {
        add('INACCESSIBLE_REVIEWER_FLOW', 'reviewerRehearsal', 'clean-session reviewer rehearsal has not passed');
    }

    // Isolation ---------------------------------------------------------------------
    const isolation = bundle.isolation || {};
    if (isolation.liveVerified !== true) add('ISOLATION_ISSUE', 'isolation.liveVerified', 'live isolation is not verified');
    if (isolation.checklistTotal !== 20 || isolation.checklistVerifiedCount !== 20) {
        add('ISOLATION_ISSUE', 'isolation.checklistVerifiedCount', 'all 20 isolation checklist items must be verified live');
    }
    if (isolation.productionUnaffected !== true) {
        add('ISOLATION_ISSUE', 'isolation.productionUnaffected', 'production non-impact is not proven');
    }
    if (isolation.queueSseSeparate !== true) {
        add('ISOLATION_ISSUE', 'isolation.queueSseSeparate', 'queue/SSE DB isolation is not proven');
    }
    const isolationRefInvalid = !nonEmptyString(isolation.evidenceRef)
        || (!synthetic && (isolation.evidenceRef.startsWith('synthetic:')
            || /synthetic/i.test(isolation.evidenceSource || '')));
    if (isolationRefInvalid) {
        add('ISOLATION_ISSUE', 'isolation.evidenceRef', 'isolation requires a live evidence reference');
    }

    // CI / review -------------------------------------------------------------------
    const ci = bundle.ci || {};
    if (ci.requiredChecksPass !== true) {
        add('CI_INCOMPLETE', 'ci.requiredChecksPass', 'required CI checks have not passed on the candidate');
    }
    if (ci.unresolvedFindings !== 0) {
        add('UNRESOLVED_FINDINGS', 'ci.unresolvedFindings', 'unresolved review findings remain');
    }
    if (ci.noUiDiff !== true) {
        add('NO_UI_VIOLATION', 'ci.noUiDiff', 'the candidate diff is not proven free of UI implementation');
    }
    if (nonEmptyString(testedSha) && ci.reviewedSha !== testedSha) {
        add('MISMATCHED_SHA', 'ci.reviewedSha', 'CI reviewed SHA does not match the tested SHA');
    }

    // Verdict -----------------------------------------------------------------------
    let computedVerdict;
    if (synthetic) {
        computedVerdict = issues.length === 0 ? 'SYNTHETIC_ONLY_PASS' : 'SYNTHETIC_ONLY_FAIL';
    } else if (declaredVerdict === 'META_REVIEW_NOT_REQUIRED') {
        const alt = bundle.alternativeCoverage || {};
        if (alt.objectiveFullyCovered !== true || !nonEmptyString(alt.evidenceRef)) {
            add('UNRESOLVED_PREREQUISITE', 'alternativeCoverage', 'NOT_REQUIRED requires documented full coverage by the baseline');
        }
        computedVerdict = issues.length === 0 ? 'META_REVIEW_NOT_REQUIRED' : 'META_REVIEW_BLOCKED';
    } else {
        computedVerdict = issues.length === 0 ? 'META_REVIEW_GO' : 'META_REVIEW_BLOCKED';
    }

    let consistent = true;
    if (!synthetic) {
        if (!LIVE_VERDICTS.includes(declaredVerdict)) {
            consistent = false;
        } else if (declaredVerdict !== computedVerdict) {
            add('CONTRADICTORY_VERDICT', 'declaredVerdict', `declared ${declaredVerdict} does not match computed ${computedVerdict}`);
            consistent = false;
        }
        if (declaredVerdict === 'META_REVIEW_GO' && computedVerdict !== 'META_REVIEW_GO') {
            consistent = false;
        }
    } else {
        consistent = label === 'SYNTHETIC ONLY' && declaredVerdict === 'SYNTHETIC_ONLY' && issues.length === 0;
    }

    const ok = synthetic
        ? (issues.length === 0 && label === 'SYNTHETIC ONLY' && declaredVerdict === 'SYNTHETIC_ONLY')
        : (computedVerdict === 'META_REVIEW_GO' && consistent);

    return {
        ok,
        label: synthetic ? (label || 'UNLABELLED') : 'LIVE',
        syntheticOnly: synthetic,
        evidenceSource: bundle.evidenceSource || null,
        computedVerdict,
        declaredVerdict,
        consistent,
        issues,
        manualReviewRequired,
        checkedAt: new Date(nowTime).toISOString(),
        bundleExpiresAt: expiresAt !== null ? new Date(expiresAt).toISOString() : null,
    };
}

function formatResult(result) {
    const lines = [
        `Meta App Review readiness check (${result.label})`,
        `evidence source: ${result.evidenceSource}`,
        `computed verdict: ${result.computedVerdict}`,
        `declared verdict: ${result.declaredVerdict}`,
        `consistent: ${result.consistent}`,
        `checked at: ${result.checkedAt}`,
    ];
    if (result.syntheticOnly) {
        lines.push('result is SYNTHETIC ONLY — never live proof and never META_REVIEW_GO');
    }
    if (result.issues.length > 0) {
        lines.push(`issues (${result.issues.length}):`);
        for (const issue of result.issues) {
            lines.push(`  - ${issue.code} [${issue.field}]: ${issue.message}`);
        }
    } else {
        lines.push('issues: none');
    }
    if (result.manualReviewRequired.length > 0) {
        lines.push(`manual evidence review required: ${result.manualReviewRequired.length} private reference(s)`);
    }
    return lines.join('\n');
}

function parseArgs(argv) {
    let bundlePath = null;
    let bundleDir = null;
    let now = null;
    let fixtureCheck = false;
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--fixture-check') fixtureCheck = true;
        else if (arg === '--bundle') { bundlePath = argv[i + 1]; i += 1; }
        else if (arg.startsWith('--bundle=')) bundlePath = arg.slice('--bundle='.length);
        else if (arg === '--bundle-dir') { bundleDir = argv[i + 1]; i += 1; }
        else if (arg.startsWith('--bundle-dir=')) bundleDir = arg.slice('--bundle-dir='.length);
        else if (arg === '--now') { now = argv[i + 1]; i += 1; }
        else if (arg.startsWith('--now=')) now = arg.slice('--now='.length);
    }
    return { bundlePath, bundleDir, now, fixtureCheck };
}

function runCli(argv = process.argv.slice(2)) {
    const { bundlePath, bundleDir, now, fixtureCheck } = parseArgs(argv);
    if (!bundlePath) {
        process.stderr.write('usage: meta-review-readiness.js --bundle <readiness.json> [--bundle-dir <dir>] [--now <ISO-8601>] [--fixture-check]\n');
        return 2;
    }
    let bundle;
    try {
        bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    } catch (_) {
        process.stderr.write('readiness bundle could not be read as JSON\n');
        return 2;
    }
    const result = evaluateReadiness(bundle, {
        now: now || undefined,
        bundleDir: bundleDir ? path.resolve(bundleDir) : path.dirname(path.resolve(bundlePath)),
    });
    process.stdout.write(`${formatResult(result)}\n`);
    if (result.syntheticOnly) return fixtureCheck && result.ok ? 0 : 1;
    return result.ok ? 0 : 1;
}

module.exports = {
    REQUIRED_BUNDLE_FILES,
    ALLOWED_NEW_PERMISSIONS,
    BASELINE_PERMISSIONS,
    DEFAULT_LIMITS,
    evaluateReadiness,
    formatResult,
    parseArgs,
    runCli,
};

if (require.main === module) {
    process.exitCode = runCli();
}
