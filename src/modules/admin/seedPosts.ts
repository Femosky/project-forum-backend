import { createHash, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { Request, Router } from 'express';
import { z } from 'zod';
import prisma from '../../prismaConnection';
import { env } from '../../config/env';
import { HttpError, badRequest, forbidden, notFound, parse, unauthorized } from '../../lib/http';
import { commentBody, communityRef, postBody, title, username } from '../../shared/validation';
import { idOrShortId } from '../../lib/ids';
import { toPublicComment, toPublicPost } from '../../lib/serializers';
import { SITE_ACCOUNT_USERNAME } from '../../shared/site';
import { findCommunity } from '../communities/access';
import { assertCommentable, createComment } from '../comments/service';
import { notifyForComment } from '../notifications/service';
import { switchLive } from '../posts/live';
import { createPost } from '../posts/service';
import { indexNowJob, postPath } from '../seo/jobs';
import { audit } from '../staff/service';
import { fetchPublicImage } from '../../lib/linkPreview';
import { readStoredObject } from '../../lib/storage';
import { MAX_IMAGE_BYTES, processUpload } from '../images/service';
import { checkImage } from '../safety/imageCheck';
import { socialMediaUpload } from '../social/media';

// Opening threads as seed accounts (is_seed: the launch personas and the site account), which have no password.
// Text threads, or picture threads when image_url is given (see seedPicture), never replies or votes: replies to real
// people come from real accounts.
//
// Two ways in: owners and admins from the admin panel (admin/routes.ts), and the daily trending routine with
// SEED_POST_KEY as a bearer token (/v1/seed-posts, below). The key route is off while the key is unset and opens at
// most KEY_POSTS_PER_DAY threads a day. Every thread goes to the staff audit log as seed_post.
//
// The key can also keep a seed-authored thread going without anyone at a desk (live match threads): top-level
// replies as the site account only (site_team, never the personas), at most KEY_COMMENTS_PER_DAY a day, audited as
// seed_comment; and the live switch on those threads, audited as seed_live. On the site account's own live thread
// those replies show as "Update", since the web labels the author's top-level replies that way.

// Pictures come only from Wikimedia Commons' file host (freely licensed), over https; the host is checked again
// after redirects by fetchPublicImage's public-address rule
const SEED_IMAGE_HOSTS = new Set(['upload.wikimedia.org']);
const seedImageUrl = z
    .string()
    .trim()
    .max(2048)
    .refine((value) => {
        const url = URL.canParse(value) ? new URL(value) : null;
        return url !== null && url.protocol === 'https:' && !url.port && !url.username && !url.password && SEED_IMAGE_HOSTS.has(url.hostname.toLowerCase());
    }, 'Pictures must be https links on upload.wikimedia.org');

export const seedPostSchema = z.object({ as: username, community: communityRef, title, body: postBody.default(''), image_url: seedImageUrl.optional() });

// Fetched here, then redrawn and stored like any upload (EXIF dropped, WebP, our storage, refused if explicit). The
// small copy is checked again like a picture post's: a picture that would hold the post for the admins is refused
// (seed threads aren't held), and a revealing one adds the mature label.
async function seedPicture(imageUrl: string, authorId: string) {
    let picture: Buffer | null = null;
    try {
        picture = await fetchPublicImage(imageUrl, MAX_IMAGE_BYTES);
    } catch {
        picture = null;
    }
    if (!picture) throw badRequest("That picture couldn't be fetched (missing, not a picture, or over 5 MB).", 'image_unavailable');
    const image = await processUpload(picture, 'post_image', authorId);
    const small = await readStoredObject([...image.variants].sort((a, b) => a.width - b.width)[0]?.url ?? image.url);
    const verdict = small ? await checkImage(small, 'post_image') : null;
    if (verdict?.action === 'refuse' || verdict?.action === 'hold_for_admins') {
        throw badRequest("This picture can't be posted here.", 'image_refused');
    }
    return { image, mature: verdict?.action === 'label_mature' };
}

const KEY_POSTS_PER_DAY = 10;
const KEY_COMMENTS_PER_DAY = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export function seedAccounts() {
    return prisma.user.findMany({ where: { is_seed: true, status: 'active' }, select: { username: true, display_name: true }, orderBy: { username: 'asc' } });
}

export async function createSeedPost(request: Request, input: z.infer<typeof seedPostSchema>, via: 'admin' | 'key' = 'admin') {
    const as = input.as.toLowerCase();
    const author = await prisma.user.findUnique({ where: { username: as }, select: { id: true, is_seed: true, status: true } });
    if (!author?.is_seed || author.status !== 'active') throw badRequest('Pick one of the seed accounts.', 'not_seed_account');
    const community = await findCommunity(input.community);
    if (community.status !== 'active') throw badRequest('That community is not active.', 'community_inactive');
    const picture = input.image_url ? await seedPicture(input.image_url, author.id) : null;

    const post = await createPost({
        communityId: community.id,
        authorId: author.id,
        type: picture ? 'image' : 'text',
        title: input.title,
        body: input.body,
        image: picture?.image,
        is_anonymous: false,
        is_nsfw: community.is_nsfw || Boolean(picture?.mature),
        held_reason: null,
        shadow_hidden: false,
    });
    const path = postPath(post);
    if (community.visibility === 'public') await indexNowJob.enqueue({ paths: [path] });
    await audit(request, 'seed_post', { type: 'community', id: community.id }, { as, post_id: post.id, via, ...(input.image_url ? { image_url: input.image_url } : {}) });
    return { id: post.id, short_id: post.short_id, path };
}

// Compared as hashes so the comparison takes the same time whatever the length
function keyMatches(header: string | undefined) {
    const key = env.SEED_POST_KEY;
    const given = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!key || !given) return false;
    const digest = (value: string) => createHash('sha256').update(value).digest();
    return timingSafeEqual(digest(given), digest(key));
}

export const seedPostKeyRoutes = Router();

seedPostKeyRoutes.use((request, _response, next) => {
    if (!env.SEED_POST_KEY) return next(notFound());
    if (!keyMatches(request.get('authorization'))) return next(unauthorized('A valid posting key is needed.', 'invalid_key'));
    next();
});

// The brand's own videos and slides for TikTok, Instagram and X (social/media.ts)
seedPostKeyRoutes.use('/social-media', socialMediaUpload);

seedPostKeyRoutes.get('/accounts', async (_request, response) => {
    response.json({ accounts: await seedAccounts() });
});

// The key may only touch threads a seed account opened, still open, in an active community
async function seedThread(ref: string) {
    const post = await prisma.post.findUnique({
        where: idOrShortId(ref) as Prisma.PostWhereUniqueInput,
        include: { author: { select: { is_seed: true } }, community: { select: { status: true } } },
    });
    if (!post) throw notFound('Post not found');
    if (!post.author.is_seed) throw forbidden('The posting key only works on threads a seed account opened.', 'not_seed_thread');
    if (post.community.status !== 'active') throw badRequest('That community is not active.', 'community_inactive');
    return post;
}

const seedCommentSchema = z.object({ body: commentBody });

seedPostKeyRoutes.post('/:post/comments', async (request, response) => {
    const { body } = parse(seedCommentSchema, request.body);
    const post = await seedThread(String(request.params.post));
    assertCommentable(post);
    const today = await prisma.staffAudit.count({
        where: { action: 'seed_comment', staff_id: null, created_at: { gte: new Date(Date.now() - DAY_MS) } },
    });
    if (today >= KEY_COMMENTS_PER_DAY) {
        throw new HttpError(429, 'daily_limit', `The posting key adds at most ${KEY_COMMENTS_PER_DAY} replies a day.`);
    }
    const site = await prisma.user.findUnique({ where: { username: SITE_ACCOUNT_USERNAME }, select: { id: true, status: true } });
    if (!site || site.status !== 'active') throw badRequest('The site account is missing or not active.', 'site_account_unavailable');

    const comment = await createComment({ postId: post.id, authorId: site.id, body, isAnonymous: false, heldReason: null, shadowHidden: false });
    await audit(request, 'seed_comment', { type: 'post', id: post.id }, { as: SITE_ACCOUNT_USERNAME, comment_id: comment.id, via: 'key' });
    await notifyForComment(comment);
    response.status(201).json({ comment: { ...toPublicComment(comment, post.community_id, null), replies: [], more_replies: 0 } });
});

const seedLiveSchema = z.object({ live: z.boolean() });

seedPostKeyRoutes.put('/:post/live', async (request, response) => {
    const { live } = parse(seedLiveSchema, request.body);
    const post = await seedThread(String(request.params.post));
    const updated = await switchLive(post, live);
    await audit(request, 'seed_live', { type: 'post', id: post.id }, { live, via: 'key' });
    response.json({ post: toPublicPost(updated, null) });
});

seedPostKeyRoutes.post('/', async (request, response) => {
    const input = parse(seedPostSchema, request.body);
    const today = await prisma.staffAudit.count({
        where: { action: 'seed_post', staff_id: null, created_at: { gte: new Date(Date.now() - DAY_MS) } },
    });
    if (today >= KEY_POSTS_PER_DAY) throw new HttpError(429, 'daily_limit', `The posting key opens at most ${KEY_POSTS_PER_DAY} threads a day.`);
    response.status(201).json({ post: await createSeedPost(request, input, 'key') });
});
