'use strict';

/**
 * Read-only Page post reference service (pages_read_engagement).
 *
 * Lists a bounded set of the merchant's own connected Page's published posts
 * for in-Inbox reference. Strictly read-only:
 *   - tenant-scoped: the channel must belong to the requesting shop;
 *   - no persistence: nothing is stored, no catalog/price/stock is touched;
 *   - no comments, followers, insights or paging URLs are read;
 *   - provider ids and tokens never leave this module (opaque per-response keys
 *     only), and only malformed provider rows are dropped as an honest partial.
 *     Truncating to the bounded limit or skipping a post without text is
 *     normal, not partial data.
 */

const crypto = require('crypto');
const { AppError } = require('../../utils/AppError');
const { getProvider } = require('./provider.registry');

const PAGE_POSTS_BUDGET_MS = 10_000;
const PAGE_POSTS_MAX_POSTS = 10;
const PAGE_POSTS_MAX_MESSAGE_LENGTH = 2000;

function opaqueKey() {
    return crypto.randomBytes(18).toString('base64url');
}

function validProviderId(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/\s/.test(value);
}

function safeIsoTime(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * @param {{ channel: object, shopId: string }} input
 * @returns {Promise<{ posts: Array<{ postKey: string, message: string, createdTime: string|null }>,
 *   partial: boolean, reason: 'PAGE_POSTS_PARTIAL'|null }>}
 */
async function listPagePosts({ channel, shopId }) {
    if (!channel || String(channel.shop_id) !== String(shopId)) {
        throw new AppError('Channel not found', 404);
    }
    if (channel.platform !== 'facebook') {
        throw new AppError('Page posts are unavailable for this Page', 502, 'PAGE_POSTS_UNAVAILABLE');
    }
    const provider = getProvider(channel.platform);
    if (!provider || typeof provider.listPagePosts !== 'function') {
        throw new AppError('Page posts are unavailable for this Page', 502, 'PAGE_POSTS_UNAVAILABLE');
    }

    const raw = await provider.listPagePosts({
        channel,
        timeoutMs: PAGE_POSTS_BUDGET_MS,
        limit: PAGE_POSTS_MAX_POSTS,
    });
    // A malformed provider result is unavailable, never an empty list.
    if (!raw || !Array.isArray(raw.posts)) {
        throw new AppError('Page posts are temporarily unavailable.', 502, 'PAGE_POSTS_UNAVAILABLE');
    }

    const allRawPosts = raw.posts;
    const rawPosts = allRawPosts.slice(0, PAGE_POSTS_MAX_POSTS);
    let partial = false;
    const posts = [];

    for (const rawPost of rawPosts) {
        const providerPostId = rawPost?.id === null || rawPost?.id === undefined ? '' : String(rawPost.id);
        if (!rawPost || typeof rawPost !== 'object'
            || !validProviderId(providerPostId)
            || typeof rawPost.message !== 'string') {
            partial = true;
            continue;
        }
        // A post with no text is a normal Facebook post type, not malformed
        // provider data: skip it quietly. Truncation beyond the limit is also
        // expected and never marks the list partial.
        if (rawPost.message.trim().length === 0) continue;
        posts.push({
            postKey: opaqueKey(),
            message: rawPost.message.slice(0, PAGE_POSTS_MAX_MESSAGE_LENGTH),
            createdTime: safeIsoTime(rawPost.created_time),
        });
    }

    posts.sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')));
    return {
        posts,
        partial,
        reason: partial ? 'PAGE_POSTS_PARTIAL' : null,
    };
}

module.exports = {
    PAGE_POSTS_BUDGET_MS,
    PAGE_POSTS_MAX_POSTS,
    PAGE_POSTS_MAX_MESSAGE_LENGTH,
    listPagePosts,
    _private: {
        opaqueKey,
        safeIsoTime,
        validProviderId,
    },
};
