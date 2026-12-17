const express = require('express');
const orderController = require('./order.controller');
const orderValidator = require('./order.validator');
const { validate } = require('../helpers');
const { authenticate } = require('../../middleware/auth.middleware');
const { verifyShopAccess } = require('../../middleware/shop-access.middleware');
const { requireOwnerOrAdmin } = require('../../middleware/shop-permission.middleware');

const router = express.Router();

// All order routes require authentication
router.use(authenticate);
router.use(verifyShopAccess);

const requireOwnerForPaymentCorrection = (req, res, next) => {
    const body = req.body || {};
    if (Object.prototype.hasOwnProperty.call(body, 'payment_method')
        || Object.prototype.hasOwnProperty.call(body, 'payment_status')) {
        return requireOwnerOrAdmin(req, res, next);
    }
    return next();
};

// Legacy routes (for backward compatibility)
// Keep static legacy paths before parameterized routes to avoid route shadowing.
router.get('/list', validate(orderValidator.getOrders), orderController.listOrders);
router.get('/get', validate(orderValidator.legacyGet), orderController.getOrder);
router.post('/create', validate(orderValidator.createOrder), orderController.createOrder);
router.post('/update', validate(orderValidator.legacyUpdate), requireOwnerForPaymentCorrection, orderController.updateOrder);
router.post('/delete', validate(orderValidator.legacyDelete), orderController.deleteOrder);

// Additional routes
router.post('/draft', validate(orderValidator.createOrder), orderController.createDraftOrder);
router.post('/confirm', validate(orderValidator.confirmOrder), orderController.confirmOrder);

// Bug #7: bulk order creation — must be before /:id to avoid param capture.
// M08 ORD-12 (F-12): canonical row validation + batch idempotency identity.
router.post('/bulk', validate(orderValidator.bulkCreateOrders), orderController.bulkCreateOrders);

// M08 ORD-16 (F-26): backend filtered export — static path before /:id.
router.get('/export', validate(orderValidator.exportOrders), orderController.exportOrders);

// D3: Return requests — static path must be before /:id to avoid param capture
router.get('/returns', orderController.getReturnRequests);

// RESTful routes
router.get('/', validate(orderValidator.getOrders), orderController.getOrders);
router.get('/by-customer/:customerId', orderController.getOrdersByCustomer);
// Worklist chip counts. Declared before '/:id' so the literal path never falls
// through to the UUID-validated detail route.
router.get('/counts', orderController.getOrderCounts);
router.get('/:id', validate(orderValidator.getOrderById), orderController.getOrderById);
router.post('/', validate(orderValidator.createOrder), orderController.createOrderRest);
router.post('/:orderId/confirm', orderController.confirmOrder);
router.patch('/:id', validate(orderValidator.updateOrder), requireOwnerForPaymentCorrection, orderController.updateOrderById);
router.post('/:orderId/cancel', orderController.cancelOrder);
router.patch('/:orderId/cancel', orderController.cancelOrder);
router.post('/:orderId/return-request', orderController.createReturnRequest);
// Courier booking
router.get('/:orderId/courier/eligibility', orderController.getCourierEligibility);
router.put('/:orderId/courier/destination', validate(orderValidator.confirmCourierDestination), orderController.confirmCourierDestination);
router.post('/:orderId/courier', orderController.bookCourier);
router.post('/:orderId/book-courier', orderController.bookCourier);
// D3: Return automation endpoints
router.post('/:orderId/return', orderController.initiateReturn);
router.patch('/:orderId/return/status', validate(orderValidator.updateReturnStatus), orderController.updateReturnStatus);
// M08 ORD-17: controlled amendment surface (stock-reconciled line/amount edits).
router.patch('/:id/amend', validate(orderValidator.amendOrder), orderController.amendOrder);
// M08 ORD-19: durable activity history for the detail view.
router.get('/:id/activity', validate(orderValidator.getOrderById), orderController.getOrderActivity);
router.delete('/:id', validate(orderValidator.deleteOrder), orderController.deleteOrderById);

module.exports = router;
