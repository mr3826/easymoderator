const express = require('express');
const customerController = require('./customer.controller');
const customerValidator = require('./customer.validator');
const { validate } = require('../helpers');
const { authenticate } = require('../../middleware/auth.middleware');
const { idempotencyMiddleware } = require('../audit/idempotency.middleware');
const { auditLogMiddleware } = require('../audit/audit.middleware');

const router = express.Router();

// All customer routes require authentication
router.use(authenticate);

// ─── Legacy routes must come BEFORE /:id ──────────────────────────────────────
// Express matches routes in registration order. /list and /get are literal paths
// and would be swallowed by /:id if registered after it.

const deprecationWarning = (_req, res, next) => {
    res.set('Deprecation', 'true');
    res.set('Sunset', 'Sat, 01 Nov 2026 00:00:00 GMT');
    res.set('Link', '</api/customer>; rel="successor-version"');
    next();
};

router.get(
    '/list',
    deprecationWarning,
    validate({ query: customerValidator.listCustomers }),
    customerController.listCustomers
);

router.get(
    '/get',
    deprecationWarning,
    validate({ query: customerValidator.getCustomer }),
    customerController.getCustomer
);

router.post(
    '/create',
    deprecationWarning,
    idempotencyMiddleware,
    validate({ body: customerValidator.createCustomer }),
    customerController.createCustomer,
    auditLogMiddleware('CREATE', 'CUSTOMER')
);

router.post(
    '/update',
    deprecationWarning,
    idempotencyMiddleware,
    validate({ body: customerValidator.updateCustomer }),
    customerController.updateCustomer,
    auditLogMiddleware('UPDATE', 'CUSTOMER')
);

// ─── V2 External API (channel integrations / webhooks) ────────────────────────
// Also before /:id because /external/:customerId would otherwise match /:id='external'

router.get(
    '/external/:customerId',
    validate({ params: customerValidator.getCustomerExternal }),
    customerController.getCustomerExternal
);

router.post(
    '/external',
    idempotencyMiddleware,
    validate({ body: customerValidator.createCustomerExternal }),
    customerController.createCustomerExternal
);

router.patch(
    '/external/:customerId',
    idempotencyMiddleware,
    validate({ body: customerValidator.updateCustomerExternal }),
    customerController.updateCustomerExternal
);

// ─── RESTful routes ────────────────────────────────────────────────────────────

router.get(
    '/',
    validate({ query: customerValidator.listCustomers }),
    customerController.getCustomers
);

// ─── MW-V1 CRM Lite: tag vocabulary (literal paths BEFORE '/:id') ────────────
const customerTagsController = require('./customer-tags.controller');
const customerTagsValidator = require('./customer-tags.validator');

router.get('/tags', customerTagsController.listVocabulary);
router.post('/tags', validate({ body: customerTagsValidator.tagName }), customerTagsController.createTag);
router.patch('/tags/:tagId', validate({
    params: customerTagsValidator.tagParams,
    body: customerTagsValidator.tagName,
}), customerTagsController.renameTag);
router.delete('/tags/:tagId', validate({ params: customerTagsValidator.tagParams }), customerTagsController.deleteTag);

router.get(
    '/:id',
    validate({ params: customerValidator.getCustomerById }),
    customerController.getCustomerById
);

router.post(
    '/',
    idempotencyMiddleware,
    validate({ body: customerValidator.createCustomer }),
    customerController.createCustomerRest,
    auditLogMiddleware('CREATE', 'CUSTOMER')
);

router.patch(
    '/:id',
    idempotencyMiddleware,
    validate({ body: customerValidator.updateCustomerById }),
    customerController.updateCustomerById,
    auditLogMiddleware('UPDATE', 'CUSTOMER')
);

router.delete(
    '/:id',
    idempotencyMiddleware,
    validate({ params: customerValidator.deleteCustomerById }),
    customerController.deleteCustomerById,
    auditLogMiddleware('DELETE', 'CUSTOMER')
);

// ─── Customer Memory routes ─────────────────────────────────────────────────
//
// AUTHZ POSTURE (M09 continuation CI-15/16 record, 2026-12-13):
// This router is authenticate-only — no router.use(verifyShopAccess). Two
// contracts forbid adding it here: (1) the deprecated /list + /get paths
// above carry Deprecation/Sunset headers and their external callers, and
// (2) the external-v2 API-key contract resolves its own shop binding, which
// session-membership verification would reject. Tenant safety therefore lives
// in the services: every read/write below takes shopId from the verified JWT
// (req.user.shopId) and re-filters by it, and customer-notes.service enforces
// membership + author-or-owner/admin on mutations. Pinned by
// pilot-intelligence-boundary.security.test.js (no ai/ or jobs/ import of
// notes; notes reachable only through this merchant REST surface).

const customerMemoryService = require('./customer-memory.service');

// GET /customer/:customerId/memory - Get customer preferences/memory
router.get('/:customerId/memory', async (req, res, next) => {
    try {
        const { shopId } = req.user;
        const { customerId } = req.params;
        const memory = await customerMemoryService.getCustomerMemory(shopId, customerId);
        res.status(200).json({ success: true, data: memory || null });
    } catch (error) {
        next(error);
    }
});

// GET /customer/:customerId/memory/context - Get AI personalization context string
router.get('/:customerId/memory/context', async (req, res, next) => {
    try {
        const { shopId } = req.user;
        const { customerId } = req.params;
        const context = await customerMemoryService.getPersonalizationContext(shopId, customerId);
        res.status(200).json({ success: true, data: { context } });
    } catch (error) {
        next(error);
    }
});

// ─── MW-V1 CRM Lite: staff-private customer notes (doc 05) ─────────────────
// Membership, shop-scope and author rules are enforced INSIDE
// customer-notes.service; audits reference ids/lengths only.

const customerNotesController = require('./customer-notes.controller');
const customerNotesValidator = require('./customer-notes.validator');

router.get(
    '/:id/notes',
    validate({ params: customerNotesValidator.byId, query: customerNotesValidator.listQuery }),
    customerNotesController.listNotes
);

router.post(
    '/:id/notes',
    validate({ params: customerNotesValidator.byId, body: customerNotesValidator.body }),
    customerNotesController.createNote
);

router.patch(
    '/:id/notes/:noteId',
    validate({ params: customerNotesValidator.byNoteId, body: customerNotesValidator.body }),
    customerNotesController.updateNote
);

router.delete(
    '/:id/notes/:noteId',
    validate({ params: customerNotesValidator.byNoteId }),
    customerNotesController.deleteNote
);

// MW-V1 CRM Lite: per-customer tag assignments (replace-set).
router.get(
    '/:id/tags',
    validate({ params: customerNotesValidator.byId }),
    customerTagsController.listCustomerTags
);

router.put(
    '/:id/tags',
    validate({ params: customerNotesValidator.byId, body: customerTagsValidator.assignment }),
    customerTagsController.setCustomerTags
);

module.exports = router;
