const OrderSessionService = require('./order-session-standalone.service');
const { body, validationResult } = require('express-validator');

class OrderSessionController {
    /**
     * Start a new order session
     */
    static async startOrderSession(req, res) {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array()
                });
            }

            const {
                customer_id,
                customer_channel_id,
                meta_channel_id,
                channel,
                initial_message,
                entities,
                product_info
            } = req.body;
            const shop_id = req.user.shopId;

            const result = await OrderSessionService.startOrderSession({
                shop_id,
                customer_id,
                customer_channel_id,
                meta_channel_id,
                channel,
                initial_message,
                entities,
                product_info
            });

            res.json({
                success: true,
                ...result
            });
        } catch (error) {
            console.error('Start order session error:', error);
            res.status(error.statusCode || 500).json({
                success: false,
                error: error.message || 'Failed to start order session',
                code: error.code || 'ORDER_SESSION_START_FAILED',
            });
        }
    }

    /**
     * Process a step in the order flow
     */
    static async processStep(req, res) {
        try {
            const errors = validationResult(req);
            if (!errors.isEmpty()) {
                return res.status(400).json({
                    success: false,
                    errors: errors.array()
                });
            }

            const { id } = req.params;
            const shopId = req.user.shopId;
            const { answer, raw_message } = req.body;

            const result = await OrderSessionService.processStep(id, shopId, answer, raw_message);

            res.json({
                success: true,
                ...result
            });
        } catch (error) {
            console.error('Process step error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to process step'
            });
        }
    }

    /**
     * Get active session for a customer
     */
    static async getActiveSession(req, res) {
        try {
            const shop_id = req.user.shopId;
            const customerChannelId = req.query.customer_channel_id || req.query.customer_id;
            const metaChannelId = req.query.meta_channel_id || null;

            if (!shop_id || !customerChannelId) {
                return res.status(400).json({
                    success: false,
                    error: 'customer_channel_id is required'
                });
            }

            const session = await OrderSessionService.getActiveSession(shop_id, customerChannelId, metaChannelId);

            if (!session) {
                return res.json({
                    success: true,
                    session: null
                });
            }

            res.json({
                success: true,
                session: {
                    id: session.id,
                    current_step: session.current_step,
                    step_data: session.step_data,
                    product_info: session.product_info,
                    status: session.status
                }
            });
        } catch (error) {
            console.error('Get active session error:', error);
            res.status(500).json({
                success: false,
                error: 'Failed to get active session'
            });
        }
    }

    /**
     * Get session state
     */
    static async getSessionState(req, res) {
        try {
            const { id } = req.params;
            const shopId = req.user.shopId;

            const state = await OrderSessionService.getSessionState(id, shopId);

            res.json({
                success: true,
                ...state
            });
        } catch (error) {
            console.error('Get session state error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to get session state'
            });
        }
    }

    /**
     * Confirm order
     */
    static async confirmOrder(req, res) {
        try {
            const { id } = req.params;
            const shopId = req.user.shopId;

            // This is essentially the same as processing the final confirmation step
            const result = await OrderSessionService.processStep(id, shopId, 'YES');

            res.json({
                success: true,
                ...result
            });
        } catch (error) {
            console.error('Confirm order error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to confirm order'
            });
        }
    }

    /**
     * M-1 (founder amendment 6): merchant one-click conversion of the
     * AI-prepared cart at the summary step. HUMAN-originated commit — rides
     * the merchant order service (RBAC, server-authoritative live catalog
     * pricing/stock, COD-unpaid, deterministic idempotency) and never the
     * AI Action Gate; the autonomous-order-creation posture is unchanged.
     */
    static async merchantConvert(req, res) {
        try {
            const { id } = req.params;
            const shopId = req.user.shopId;
            const result = await OrderSessionService.convertSessionForMerchant(
                id, shopId, req.user.userId,
            );
            return res.status(200).json({
                success: true,
                converted: true,
                idempotent_replay: result.idempotentReplay === true,
                order: {
                    id: result.order.id,
                    order_number: result.order.order_number,
                    order_status: result.order.order_status,
                    payment_status: result.order.payment_status,
                    total: result.order.total,
                },
            });
        } catch (error) {
            const status = Number(error.status) >= 400 && Number(error.status) < 500
                ? Number(error.status) : 500;
            if (status === 500) console.error('Merchant convert error:', error);
            return res.status(status).json({
                success: false,
                error: { code: error.code || 'CONVERT_FAILED', message: error.message },
            });
        }
    }

    /**
     * Cancel session
     */
    static async cancelSession(req, res) {
        try {
            const { id } = req.params;
            const shopId = req.user.shopId;

            const result = await OrderSessionService.cancelSession(id, shopId);

            res.json({
                success: true,
                ...result
            });
        } catch (error) {
            console.error('Cancel session error:', error);
            res.status(500).json({
                success: false,
                error: error.message || 'Failed to cancel session'
            });
        }
    }
}

module.exports = OrderSessionController;
