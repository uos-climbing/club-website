import express from 'express';
import { dbAll, dbGet, dbRun, inTransaction } from '../utils/db';
import { authenticateToken, requireCommittee } from '../middleware/auth';
import crypto from 'crypto';
import { logAudit } from '../services/audit';

const router = express.Router();

async function getElectionsOpen(): Promise<boolean> {
    const config = await dbGet<{ value: string }>('SELECT value FROM config WHERE key = ?', ['electionsOpen']).catch(
        () => null
    );
    return !!config && config.value === 'true';
}

/** Only members with an active membership may vote (elections and referendums). */
async function isActiveMember(userId: string): Promise<boolean> {
    const row = await dbGet<{ membershipStatus: string }>('SELECT membershipStatus FROM users WHERE id = ?', [
        userId
    ]).catch(() => undefined);
    return row?.membershipStatus === 'active';
}

const NOT_ELIGIBLE = { error: 'Only members with an active membership can vote' };

router.get('/candidates', authenticateToken, async (req, res) => {
    try {
        // Vote counts stay hidden from everyone while voting is open (no bandwagon
        // effect); they are returned once the committee closes the election.
        const electionsOpen = await getElectionsOpen();
        const rows = await dbAll<any>(
            `
        SELECT u.id, u.name, c.manifesto, c.role, c.presentationLink,
        (SELECT COUNT(*) FROM votes v WHERE v.candidateId = u.id AND v.role = c.role) as voteCount
        FROM candidates c
        JOIN users u ON c.userId = u.id
    `
        );
        res.json(rows.map((r) => ({ ...r, voteCount: electionsOpen ? null : r.voteCount })));
    } catch {
        res.status(500).json({ error: 'Database error' });
    }
});

router.post('/apply', authenticateToken, async (req: any, res) => {
    const { manifesto, role, presentationLink } = req.body;
    if (!manifesto || !role) return res.status(400).json({ error: 'Manifesto and role are required' });

    if (!(await getElectionsOpen())) {
        return res.status(403).json({ error: 'Elections are not currently open' });
    }

    try {
        await dbRun('INSERT INTO candidates (userId, manifesto, role, presentationLink) VALUES (?, ?, ?, ?)', [
            req.user.id,
            manifesto,
            role,
            presentationLink || null
        ]);
        res.json({ success: true });
    } catch (err: any) {
        if (err?.message?.includes('UNIQUE constraint failed')) {
            return res.status(400).json({ error: 'You are already a candidate' });
        }
        res.status(500).json({ error: 'Database error' });
    }
});

router.post('/withdraw', authenticateToken, async (req: any, res) => {
    if (!(await getElectionsOpen())) {
        return res.status(403).json({ error: 'Elections are not currently open' });
    }

    try {
        // Votes cast for a withdrawn candidate are released, so those members can
        // vote again for that position.
        await inTransaction(async () => {
            await dbRun('DELETE FROM votes WHERE candidateId = ?', [req.user.id]);
            await dbRun('DELETE FROM candidates WHERE userId = ?', [req.user.id]);
        });
        res.json({ success: true });
    } catch {
        res.status(500).json({ error: 'Database error' });
    }
});

router.get('/status', authenticateToken, async (req: any, res) => {
    // Sequential lookups; original treated every query error as 500 except the
    // config check, whose failure simply meant "elections closed".
    let votes: { role: string; candidateId: string }[], candidate: any;
    try {
        votes = await dbAll('SELECT role, candidateId FROM votes WHERE userId = ?', [req.user.id]);
        candidate = await dbGet('SELECT manifesto, role FROM candidates WHERE userId = ?', [req.user.id]);
    } catch {
        return res.status(500).json({ error: 'Database error' });
    }
    const electionsOpen = await getElectionsOpen();
    const eligibleToVote = await isActiveMember(req.user.id);

    res.json({
        hasVoted: votes.length > 0,
        // role -> candidateId the member voted for (one vote per position)
        votedRoles: Object.fromEntries(votes.map((v) => [v.role, v.candidateId])),
        isCandidate: !!candidate,
        candidateRole: candidate?.role,
        eligibleToVote,
        electionsOpen
    });
});

router.post('/vote', authenticateToken, async (req: any, res) => {
    const { candidateId } = req.body;
    if (!candidateId) return res.status(400).json({ error: 'Candidate ID is required' });

    if (!(await getElectionsOpen())) {
        return res.status(403).json({ error: 'Elections are not currently open' });
    }
    if (!(await isActiveMember(req.user.id))) {
        return res.status(403).json(NOT_ELIGIBLE);
    }

    const candidate = await dbGet<{ role: string }>('SELECT role FROM candidates WHERE userId = ?', [
        String(candidateId)
    ]).catch(() => null);
    if (candidate === null) return res.status(500).json({ error: 'Database error' });
    if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

    try {
        await dbRun('INSERT INTO votes (userId, role, candidateId) VALUES (?, ?, ?)', [
            req.user.id,
            candidate.role,
            String(candidateId)
        ]);
        res.json({ success: true });
    } catch (err: any) {
        if (err?.message?.includes('UNIQUE constraint failed')) {
            return res.status(400).json({ error: 'You have already voted for this position' });
        }
        res.status(500).json({ error: 'Database error' });
    }
});

// Committee-only full election reset. Genuinely transactional: the whole
// statement list runs inside one serialized BEGIN IMMEDIATE…COMMIT block
// (utils/db.ts), so concurrent resets queue instead of interleaving into a
// nested-transaction error, and failures roll back and surface as 500.
router.post('/reset', authenticateToken, requireCommittee, async (req: any, res) => {
    try {
        await inTransaction(async () => {
            await dbRun('DELETE FROM votes');
            await dbRun('DELETE FROM candidates');
            await dbRun('DELETE FROM referendum_votes');
            await dbRun('DELETE FROM referendums');
            await dbRun('UPDATE config SET value = ? WHERE key = ?', ['false', 'electionsOpen']);
        });
        void logAudit(req.user, 'elections.reset', 'elections');
        res.json({ success: true });
    } catch {
        res.status(500).json({ error: 'Database error during reset' });
    }
});

router.get('/referendums', authenticateToken, async (req: any, res) => {
    try {
        // Tallies are hidden while voting is open, as for candidate votes.
        const electionsOpen = await getElectionsOpen();
        const rows = await dbAll<any>(
            `
        SELECT r.id, r.title, r.description, r.createdAt,
        (SELECT COUNT(*) FROM referendum_votes rv WHERE rv.referendumId = r.id AND rv.choice = 'yes') as yesCount,
        (SELECT COUNT(*) FROM referendum_votes rv WHERE rv.referendumId = r.id AND rv.choice = 'no') as noCount,
        (SELECT COUNT(*) FROM referendum_votes rv WHERE rv.referendumId = r.id AND rv.choice = 'abstain') as abstainCount,
        (SELECT choice FROM referendum_votes rv WHERE rv.referendumId = r.id AND rv.userId = ?) as myVote
        FROM referendums r
        ORDER BY r.createdAt DESC
    `,
            [req.user.id]
        );
        res.json(electionsOpen ? rows.map((r) => ({ ...r, yesCount: null, noCount: null, abstainCount: null })) : rows);
    } catch {
        res.status(500).json({ error: 'Database error' });
    }
});

router.post('/referendums', authenticateToken, requireCommittee, async (req, res) => {
    const { title, description } = req.body;
    if (!title || !description) return res.status(400).json({ error: 'Title and description are required' });

    const id = crypto.randomUUID();
    const createdAt = Date.now();

    await dbRun('INSERT INTO referendums (id, title, description, createdAt) VALUES (?, ?, ?, ?)', [
        id,
        title,
        description,
        createdAt
    ]).then(
        () => res.json({ id, title, description, createdAt }),
        () => res.status(500).json({ error: 'Database error' })
    );
});

router.delete('/referendums/:id', authenticateToken, requireCommittee, async (req, res) => {
    const { id } = req.params;
    try {
        await inTransaction(async () => {
            await dbRun('DELETE FROM referendum_votes WHERE referendumId = ?', [id]);
            await dbRun('DELETE FROM referendums WHERE id = ?', [id]);
        });
        res.json({ success: true });
    } catch {
        res.status(500).json({ error: 'Database error' });
    }
});

router.post('/referendums/:id/vote', authenticateToken, async (req: any, res) => {
    const { id } = req.params;
    const { choice } = req.body;

    if (!['yes', 'no', 'abstain'].includes(choice)) {
        return res.status(400).json({ error: 'Invalid choice. Must be yes, no, or abstain.' });
    }

    if (!(await getElectionsOpen())) {
        return res.status(403).json({ error: 'Elections are not currently open' });
    }
    if (!(await isActiveMember(req.user.id))) {
        return res.status(403).json(NOT_ELIGIBLE);
    }
    const referendum = await dbGet('SELECT id FROM referendums WHERE id = ?', [id]).catch(() => null);
    if (referendum === null) return res.status(500).json({ error: 'Database error' });
    if (!referendum) return res.status(404).json({ error: 'Referendum not found' });

    try {
        await dbRun('INSERT INTO referendum_votes (userId, referendumId, choice) VALUES (?, ?, ?)', [
            req.user.id,
            id,
            choice
        ]);
        res.json({ success: true });
    } catch (err: any) {
        if (err?.message?.includes('UNIQUE constraint failed')) {
            return res.status(400).json({ error: 'You have already voted on this referendum' });
        }
        res.status(500).json({ error: 'Database error' });
    }
});

export default router;
