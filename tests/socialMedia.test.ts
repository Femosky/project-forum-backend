import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../src/app';
import { env } from '../src/config/env';
import prisma from '../src/prismaConnection';

// A minimal mp4 start: size + 'ftyp' box
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 1)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 2)]);

describe('social media staging', () => {
    it('stores the brand videos with the posting key and serves them to the social sites', async () => {
        const key = 's'.repeat(40);
        const saved = env.SEED_POST_KEY;
        try {
            env.SEED_POST_KEY = undefined;
            expect((await request(app).post('/v1/seed-posts/social-media').set('Authorization', `Bearer ${key}`).set('Content-Type', 'video/mp4').send(MP4)).status).toBe(404);

            env.SEED_POST_KEY = key;
            expect((await request(app).post('/v1/seed-posts/social-media').set('Content-Type', 'video/mp4').send(MP4)).status).toBe(401);
            // Wrong type, or a body that doesn't match its type
            const text = await request(app).post('/v1/seed-posts/social-media').set('Authorization', `Bearer ${key}`).set('Content-Type', 'text/plain').send('hello');
            expect(text.body.error.code).toBe('unsupported_media');
            const fake = await request(app).post('/v1/seed-posts/social-media').set('Authorization', `Bearer ${key}`).set('Content-Type', 'video/mp4').send(PNG);
            expect(fake.body.error.code).toBe('unsupported_media');

            const video = await request(app)
                .post('/v1/seed-posts/social-media?label=generator-safety')
                .set('Authorization', `Bearer ${key}`)
                .set('Content-Type', 'video/mp4')
                .send(MP4);
            expect(video.status).toBe(201);
            expect(video.body.file).toMatch(/^[0-9a-f-]{36}\.mp4$/);
            expect(video.body.url).toBe(`${env.API_URL}/v1/social-media/${video.body.file}`);
            expect(await prisma.staffAudit.count({ where: { action: 'social_media_upload' } })).toBe(1);

            const picture = await request(app).post('/v1/seed-posts/social-media').set('Authorization', `Bearer ${key}`).set('Content-Type', 'image/png').send(PNG);
            expect(picture.body.file).toMatch(/\.png$/);

            // Public, with CORS only for the social sites
            const fromTiktok = await request(app).get(`/v1/social-media/${video.body.file}`).set('Origin', 'https://www.tiktok.com').buffer(true);
            expect(fromTiktok.status).toBe(200);
            expect(fromTiktok.headers['content-type']).toBe('video/mp4');
            expect(fromTiktok.headers['access-control-allow-origin']).toBe('https://www.tiktok.com');
            expect(fromTiktok.headers['cross-origin-resource-policy']).toBe('cross-origin');
            expect(Buffer.from(fromTiktok.body).equals(MP4)).toBe(true);

            const fromElsewhere = await request(app).get(`/v1/social-media/${video.body.file}`).set('Origin', 'https://evil.example');
            expect(fromElsewhere.headers['access-control-allow-origin']).toBeUndefined();

            expect((await request(app).get('/v1/social-media/00000000-0000-0000-0000-000000000000.mp4')).status).toBe(404);
            expect((await request(app).get('/v1/social-media/..%2F..%2Fetc.mp4')).status).toBe(404);
        } finally {
            env.SEED_POST_KEY = saved;
        }
    });
});
