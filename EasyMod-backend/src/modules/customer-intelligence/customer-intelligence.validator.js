'use strict';

const Joi = require('joi');
const { DISMISS_REASONS } = require('./opportunity.service');
const { SEGMENT_NAMES } = require('./customer-segments');
const { CUSTOMER_CHANNEL_TYPES } = require('../customer/customer-channels');

const uuid = Joi.string().guid({ version: ['uuidv4', 'uuidv5', 'uuidv1'] }).required();

module.exports = {
    listCustomers: {
        query: Joi.object({
            page: Joi.number().integer().min(1).max(10000).default(1),
            pageSize: Joi.number().integer().min(1).max(50).default(20),
            search: Joi.string().trim().max(100).allow('').default(''),
            phone: Joi.string().trim().max(40).allow('').default(''),
            channel_type: Joi.string().valid(...CUSTOMER_CHANNEL_TYPES).optional(),
            view: Joi.string().valid('all', 'opportunities').default('all'),
            segment: Joi.string().valid(...SEGMENT_NAMES).allow('').default(''),
        }).custom((value, helpers) => {
            // segment is itself the opportunities-join filter (interested) or a
            // scan filter; combining it with view=opportunities leaves the
            // caller without a defined meaning, so it is a 400. view=all is
            // the neutral default and composes.
            if (value.segment && value.view === 'opportunities') {
                return helpers.message('segment and view=opportunities are mutually exclusive');
            }
            return value;
        }),
    },
    customerParams: {
        params: Joi.object({ customerId: uuid }),
    },
    listOpportunities: {
        query: Joi.object({
            status: Joi.string().valid('LIVE', 'OPEN', 'ACTIONED', 'CONVERTED', 'DISMISSED', 'EXPIRED', 'RESOLVED').default('LIVE'),
            strength: Joi.string().valid('HIGH', 'MEDIUM').allow('').default(''),
            sort: Joi.string().valid('priority', 'recent').default('priority'),
            page: Joi.number().integer().min(1).max(10000).default(1),
            pageSize: Joi.number().integer().min(1).max(50).default(20),
        }),
    },
    productDemand: {
        query: Joi.object({
            days: Joi.number().integer().min(1).max(180).default(30),
        }),
    },
    opportunityParams: {
        params: Joi.object({ opportunityId: uuid }),
    },
    dismissOpportunity: {
        params: Joi.object({ opportunityId: uuid }),
        body: Joi.object({
            reason: Joi.string().valid(...DISMISS_REASONS).required(),
        }),
    },
    contactedOpportunity: {
        params: Joi.object({ opportunityId: uuid }),
        body: Joi.object({}),
    },
    summary: {
        query: Joi.object({
            days: Joi.number().integer().min(1).max(180).default(30),
        }),
    },
};
