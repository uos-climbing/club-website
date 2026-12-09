import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

import { app } from '../../backend/server';
import { db } from '../../backend/db';
import { escapeHtml } from '../../backend/utils/html';

const run = (sql: string, params: unknown[] = []) =>
    new Promise<void>((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
const get = <T>(sql: string, params: unknown[] = []) =>
    new Promise<T | undefined>((resolve, reject) =>
        db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row as T | undefined)))
    );

function tokenFrom(res: request.Response): string {
    const cookies = res.headers['set-cookie'];
    const arr = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
    const c = arr.find((x: string) => x.startsWith('uscc_token='));
    return c ? c.split(';')[0].split('=')[1] : res.body.token || '';
}

describe('Security review fixes', () => {
    let rootToken: string;

    const createUser = async (prefix: string, overrides: Record<string, string> = {}) => {
        const ts = Date.now() + Math.floor(Math.random() * 100000);
        const email = `${prefix}${ts}_sec@example.com`;
        const res = await request(app)
            .post('/api/auth/register')
            .send({
                firstName: prefix,
                lastName: 'Tester',
                email,
                password: 'Password123!',
                passwordConfirm: 'Password123!',
                registrationNumber: `${prefix}-${ts}`,
                ...overrides
            });
        return { token: tokenFrom(res), id: res.body.user?.id as string, email };
    };

    beforeAll(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const res = await request(app)
            .post('/api/auth/login')
            .send({ email: 'committee@sheffieldclimbing.org', password: 'SuperSecret123!' });
        rootToken = tokenFrom(res);
    });

    afterAll(() => {
        db.close();
    });

    describe('escapeHtml', () => {
        it('escapes markup and quotes', () => {
            expect(escapeHtml('<a href="x">Bob\'s</a> & co')).toBe(
                '&lt;a href=&quot;x&quot;&gt;Bob&#39;s&lt;/a&gt; &amp; co'
            );
            expect(escapeHtml(null)).toBe('');
            expect(escapeHtml(undefined)).toBe('');
            expect(escapeHtml(42)).toBe('42');
        });
    });

    describe('committee checks use the database, not the (possibly stale) JWT', () => {
        it('a demoted committee member can no longer edit or delete other users with their old token', async () => {
            const admin = await createUser('demoted');
            const victim = await createUser('victim');

            const promote = await request(app)
                .post(`/api/admin/users/${admin.id}/promote`)
                .set('Authorization', `Bearer ${rootToken}`);
            expect(promote.status).toBe(200);

            // Fresh login => JWT now says role=committee
            const login = await request(app)
                .post('/api/auth/login')
                .send({ email: admin.email, password: 'Password123!' });
            const committeeToken = tokenFrom(login);
            expect(login.body.user.role).toBe('committee');

            // While committee: allowed
            const ok = await request(app)
                .put(`/api/users/${victim.id}`)
                .set('Authorization', `Bearer ${committeeToken}`)
                .send({ pronouns: 'they/them' });
            expect(ok.status).toBe(200);

            const demote = await request(app)
                .post(`/api/admin/users/${admin.id}/demote`)
                .set('Authorization', `Bearer ${rootToken}`);
            expect(demote.status).toBe(200);

            // Same (still unexpired) token, now refused
            const edit = await request(app)
                .put(`/api/users/${victim.id}`)
                .set('Authorization', `Bearer ${committeeToken}`)
                .send({ firstName: 'Hacked' });
            expect(edit.status).toBe(403);

            const del = await request(app)
                .delete(`/api/users/${victim.id}`)
                .set('Authorization', `Bearer ${committeeToken}`);
            expect(del.status).toBe(403);

            const committeeProfile = await request(app)
                .put('/api/committee/me')
                .set('Authorization', `Bearer ${committeeToken}`)
                .send({ bio: 'still here' });
            expect(committeeProfile.status).toBe(403);
        });
    });

    describe('PUT /api/users/:id partial updates', () => {
        it('only changes fields present in the body and keeps name in sync', async () => {
            const u = await createUser('partial');
            await request(app)
                .put(`/api/users/${u.id}`)
                .set('Authorization', `Bearer ${u.token}`)
                .send({ emergencyContactName: 'Mum', emergencyContactMobile: '07700900000', pronouns: 'she/her' });

            const res = await request(app)
                .put(`/api/users/${u.id}`)
                .set('Authorization', `Bearer ${u.token}`)
                .send({ lastName: 'Renamed' });
            expect(res.status).toBe(200);

            const row = await get<any>(
                'SELECT firstName, lastName, name, emergencyContactName, emergencyContactMobile, pronouns FROM users WHERE id = ?',
                [u.id]
            );
            expect(row).toMatchObject({
                firstName: 'partial',
                lastName: 'Renamed',
                name: 'partial Renamed',
                emergencyContactName: 'Mum',
                emergencyContactMobile: '07700900000',
                pronouns: 'she/her'
            });
        });

        it('rejects non-string and empty updates', async () => {
            const u = await createUser('badtype');
            const bad = await request(app)
                .put(`/api/users/${u.id}`)
                .set('Authorization', `Bearer ${u.token}`)
                .send({ firstName: { $gt: '' } });
            expect(bad.status).toBe(400);
            const empty = await request(app)
                .put(`/api/users/${u.id}`)
                .set('Authorization', `Bearer ${u.token}`)
                .send({ role: 'committee' });
            expect(empty.status).toBe(400);
            const row = await get<any>('SELECT role FROM users WHERE id = ?', [u.id]);
            expect(row.role).toBe('member');
        });
    });

    describe('member CSV export', () => {
        it('neutralises spreadsheet formulas in member-controlled fields', async () => {
            const u = await createUser('csv');
            await request(app)
                .put(`/api/users/${u.id}`)
                .set('Authorization', `Bearer ${u.token}`)
                .send({ dietaryRequirements: '=HYPERLINK("http://evil.example","x")' });

            const res = await request(app)
                .get('/api/committee/export/members?membershipType=basic')
                .set('Authorization', `Bearer ${rootToken}`);
            expect(res.status).toBe(200);
            const line = res.text.split('\n').find((l) => l.includes(u.email));
            expect(line).toBeDefined();
            expect(line).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);
            expect(line).not.toMatch(/,=HYPERLINK/);
        });
    });

    describe('email verification code attempt limit', () => {
        it('burns the code after 5 wrong guesses', async () => {
            const u = await createUser('otp');
            await run('INSERT OR REPLACE INTO email_verifications (userId, code, expiresAt) VALUES (?, ?, ?)', [
                u.id,
                '123456',
                Date.now() + 15 * 60 * 1000
            ]);
            for (let i = 0; i < 5; i++) {
                const wrong = await request(app).post('/api/auth/verify-email').send({ userId: u.id, code: '000000' });
                expect(wrong.status).toBe(400);
            }
            // The right code no longer works: it was deleted after the 5th miss.
            const right = await request(app).post('/api/auth/verify-email').send({ userId: u.id, code: '123456' });
            expect(right.status).toBe(400);
            const row = await get('SELECT userId FROM email_verifications WHERE userId = ?', [u.id]);
            expect(row).toBeUndefined();
        });

        it('accepts a non-string code without crashing', async () => {
            const u = await createUser('otpnum');
            await run('INSERT OR REPLACE INTO email_verifications (userId, code, expiresAt) VALUES (?, ?, ?)', [
                u.id,
                '654321',
                Date.now() + 15 * 60 * 1000
            ]);
            const res = await request(app).post('/api/auth/verify-email').send({ userId: u.id, code: 654321 });
            expect(res.status).toBe(200);
        });
    });

    describe('forgot-password', () => {
        it('looks the account up case-insensitively', async () => {
            const u = await createUser('reset');
            const res = await request(app).post('/api/auth/forgot-password').send({ email: u.email.toUpperCase() });
            expect(res.status).toBe(200);
            // Background work runs after the response; give it a moment.
            await new Promise((resolve) => setTimeout(resolve, 300));
            const row = await get('SELECT token FROM password_resets WHERE userId = ?', [u.id]);
            expect(row).toBeDefined();
        });
    });
});
