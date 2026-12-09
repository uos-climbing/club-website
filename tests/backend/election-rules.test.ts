import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../../backend/server';
import { db } from '../../backend/db';

function tokenFrom(res: request.Response): string {
    const cookies = res.headers['set-cookie'];
    const arr = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
    const c = arr.find((x: string) => x.startsWith('uscc_token='));
    return c ? c.split(';')[0].split('=')[1] : res.body.token || '';
}

const setStatus = (id: string, status: string) =>
    new Promise<void>((resolve, reject) =>
        db.run('UPDATE users SET membershipStatus = ? WHERE id = ?', [status, id], (err) =>
            err ? reject(err) : resolve()
        )
    );

describe('Election rules', () => {
    let rootToken: string;

    const member = async (prefix: string, status: 'active' | 'pending' = 'active') => {
        const ts = Date.now() + Math.floor(Math.random() * 100000);
        const res = await request(app)
            .post('/api/auth/register')
            .send({
                firstName: prefix,
                lastName: 'Voter',
                email: `${prefix}${ts}_elect@example.com`,
                password: 'Password123!',
                passwordConfirm: 'Password123!',
                registrationNumber: `${prefix}-${ts}`
            });
        const id = res.body.user.id as string;
        await setStatus(id, status);
        return { id, token: tokenFrom(res) };
    };

    const setElectionsOpen = (open: boolean) =>
        request(app).post('/api/admin/config/elections').set('Authorization', `Bearer ${rootToken}`).send({ open });

    const stand = (token: string, role: string) =>
        request(app)
            .post('/api/voting/apply')
            .set('Authorization', `Bearer ${token}`)
            .send({ manifesto: `Vote me for ${role}`, role });

    const vote = (token: string, candidateId: string) =>
        request(app).post('/api/voting/vote').set('Authorization', `Bearer ${token}`).send({ candidateId });

    beforeAll(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const res = await request(app)
            .post('/api/auth/login')
            .send({ email: 'committee@sheffieldclimbing.org', password: 'SuperSecret123!' });
        rootToken = tokenFrom(res);
        await request(app).post('/api/voting/reset').set('Authorization', `Bearer ${rootToken}`);
        await setElectionsOpen(true);
    });

    afterAll(() => {
        db.close();
    });

    it('allows one vote per position, lets candidates vote, and refuses non-members', async () => {
        const presA = await member('presA');
        const presB = await member('presB');
        const treas = await member('treas');
        const voter = await member('voter');
        const pending = await member('pending', 'pending');

        expect((await stand(presA.token, 'President')).status).toBe(200);
        expect((await stand(presB.token, 'President')).status).toBe(200);
        expect((await stand(treas.token, 'Treasurer')).status).toBe(200);

        // One vote for each position...
        expect((await vote(voter.token, presA.id)).status).toBe(200);
        expect((await vote(voter.token, treas.id)).status).toBe(200);
        // ...but not two for the same position.
        const second = await vote(voter.token, presB.id);
        expect(second.status).toBe(400);
        expect(second.body.error).toBe('You have already voted for this position');

        const status = await request(app).get('/api/voting/status').set('Authorization', `Bearer ${voter.token}`);
        expect(status.body.votedRoles).toEqual({ President: presA.id, Treasurer: treas.id });
        expect(status.body.eligibleToVote).toBe(true);

        // Candidates may vote (including in a race they are not standing in).
        expect((await vote(presA.token, treas.id)).status).toBe(200);

        // Members without an active membership may not.
        const refused = await vote(pending.token, presA.id);
        expect(refused.status).toBe(403);
        const pendingStatus = await request(app)
            .get('/api/voting/status')
            .set('Authorization', `Bearer ${pending.token}`);
        expect(pendingStatus.body.eligibleToVote).toBe(false);
    });

    it('rejects a vote for someone who is not a candidate', async () => {
        const voter = await member('ghostvoter');
        const notCandidate = await member('ghost');
        const res = await vote(voter.token, notCandidate.id);
        expect(res.status).toBe(404);
    });

    it('releases votes when a candidate withdraws', async () => {
        const sec = await member('secretary');
        const voter = await member('secvoter');
        await stand(sec.token, 'Secretary');
        expect((await vote(voter.token, sec.id)).status).toBe(200);

        const withdraw = await request(app).post('/api/voting/withdraw').set('Authorization', `Bearer ${sec.token}`);
        expect(withdraw.status).toBe(200);

        const status = await request(app).get('/api/voting/status').set('Authorization', `Bearer ${voter.token}`);
        expect(status.body.votedRoles.Secretary).toBeUndefined();
    });

    it('hides vote counts and referendum tallies until voting closes', async () => {
        const viewer = await member('viewer');
        const ref = await request(app)
            .post('/api/voting/referendums')
            .set('Authorization', `Bearer ${rootToken}`)
            .send({ title: 'Raise fees?', description: 'By £1' });
        expect(ref.status).toBe(200);
        expect(
            (
                await request(app)
                    .post(`/api/voting/referendums/${ref.body.id}/vote`)
                    .set('Authorization', `Bearer ${viewer.token}`)
                    .send({ choice: 'yes' })
            ).status
        ).toBe(200);

        const openCandidates = await request(app)
            .get('/api/voting/candidates')
            .set('Authorization', `Bearer ${rootToken}`); // committee too
        expect(openCandidates.body.length).toBeGreaterThan(0);
        expect(openCandidates.body.every((c: any) => c.voteCount === null)).toBe(true);
        const openRefs = await request(app).get('/api/voting/referendums').set('Authorization', `Bearer ${rootToken}`);
        expect(openRefs.body.find((r: any) => r.id === ref.body.id).yesCount).toBeNull();

        await setElectionsOpen(false);

        const closedCandidates = await request(app)
            .get('/api/voting/candidates')
            .set('Authorization', `Bearer ${viewer.token}`);
        expect(closedCandidates.body.every((c: any) => typeof c.voteCount === 'number')).toBe(true);
        const presA = closedCandidates.body.find((c: any) => c.role === 'President' && c.voteCount === 1);
        expect(presA).toBeDefined();
        const closedRefs = await request(app)
            .get('/api/voting/referendums')
            .set('Authorization', `Bearer ${viewer.token}`);
        expect(closedRefs.body.find((r: any) => r.id === ref.body.id).yesCount).toBe(1);

        // Closed: no further votes.
        const late = await vote(viewer.token, presA.id);
        expect(late.status).toBe(403);
    });
});
