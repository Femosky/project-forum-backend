import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import prisma from '../../prismaConnection';
import { env } from '../../config/env';
import { HttpError, badRequest, notFound, parse } from '../../lib/http';
import { mediaBase, putObject, readStoredObject } from '../../lib/storage';
import { audit } from '../staff/service';

// Social media staging: the brand's own finished videos and carousel slides for TikTok, Instagram and X.
//
// The posting tools that publish @yarnterapp / @yarnter posts drive a browser, and a browser page can't be handed a
// file from disk. Instead the page fetches the file from here and attaches it itself. So:
// - POST /v1/seed-posts/social-media (SEED_POST_KEY, mounted on the key routes) stores one file: an mp4 video or a
//   PNG/JPEG picture, up to MAX_BYTES, at most UPLOADS_PER_DAY a day, audited as social_media_upload.
// - GET /v1/social-media/:file serves it, with CORS open only to the social sites' own pages, so their upload pages
//   can fetch it. Names are random and never reused; the files are made to be published anyway.
// Nothing here is shown on yarnter.com.

const MAX_BYTES = 50 * 1024 * 1024;
const UPLOADS_PER_DAY = 40;
const DAY_MS = 24 * 60 * 60 * 1000;
const PREFIX = 'social';

const TYPES: Record<string, string> = { 'video/mp4': 'mp4', 'image/png': 'png', 'image/jpeg': 'jpg' };
const CONTENT_TYPES: Record<string, string> = { mp4: 'video/mp4', png: 'image/png', jpg: 'image/jpeg' };

// The pages allowed to fetch the files (upload pages of the networks we post to)
export const SOCIAL_ORIGINS = new Set([
    'https://www.tiktok.com',
    'https://www.instagram.com',
    'https://business.facebook.com',
    'https://x.com',
]);

// Checks the first bytes, so a mislabelled body is refused
function looksLike(ext: string, body: Buffer) {
    if (ext === 'png') return body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (ext === 'jpg') return body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
    if (ext === 'mp4') return body.subarray(4, 8).toString('latin1') === 'ftyp';
    return false;
}

const uploadQuery = z.object({ label: z.string().trim().max(120).optional() });

// Mounted by seedPosts.ts on its key-protected router
export const socialMediaUpload = Router();

socialMediaUpload.post('/', express.raw({ type: Object.keys(TYPES), limit: MAX_BYTES }), async (request, response) => {
    const { label } = parse(uploadQuery, request.query);
    const contentType = (request.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const ext = TYPES[contentType];
    const body = request.body;
    if (!ext || !Buffer.isBuffer(body) || body.length === 0) {
        throw badRequest('Send an mp4 video, a PNG or a JPEG as the request body, with its Content-Type.', 'unsupported_media');
    }
    if (!looksLike(ext, body)) throw badRequest("The file doesn't match its Content-Type.", 'unsupported_media');

    const today = await prisma.staffAudit.count({
        where: { action: 'social_media_upload', staff_id: null, created_at: { gte: new Date(Date.now() - DAY_MS) } },
    });
    if (today >= UPLOADS_PER_DAY) throw new HttpError(429, 'daily_limit', `The posting key stores at most ${UPLOADS_PER_DAY} files a day.`);

    const file = `${randomUUID()}.${ext}`;
    await putObject(`${PREFIX}/${file}`, body, contentType);
    await audit(request, 'social_media_upload', { type: 'social_media', id: file }, { bytes: body.length, content_type: contentType, ...(label ? { label } : {}) });
    response.status(201).json({ file, url: `${env.API_URL}/v1/social-media/${file}`, bytes: body.length });
});

// Public, read-only
export const socialMediaRoutes = Router();

socialMediaRoutes.get('/:file', async (request, response) => {
    const file = String(request.params.file);
    const match = /^[0-9a-f-]{36}\.(mp4|png|jpg)$/.exec(file);
    if (!match) throw notFound();
    const body = await readStoredObject(`${mediaBase()}/${PREFIX}/${file}`);
    if (!body) throw notFound();
    const origin = request.get('origin');
    if (origin && SOCIAL_ORIGINS.has(origin)) {
        response.set('Access-Control-Allow-Origin', origin);
        response.vary('Origin');
    }
    response.set({ 'Content-Type': CONTENT_TYPES[match[1]], 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Robots-Tag': 'noindex', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    response.send(body);
});
