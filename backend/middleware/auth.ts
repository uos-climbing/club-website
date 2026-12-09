import jwt from 'jsonwebtoken';
import { SECRET_KEY } from '../config';
import { dbGet } from '../utils/db';

const ROOT_ADMIN_EMAIL = (process.env.ROOT_ADMIN_EMAIL || 'committee@sheffieldclimbing.org').toLowerCase();

// Middleware to verify JWT
export const authenticateToken = (req: any, res: any, next: any) => {
    // Get token from cookies, fallback to Authorization header
    let token = req.cookies?.uscc_token;
    if (!token) {
        const authHeader = req.headers['authorization'];
        token = authHeader && authHeader.split(' ')[1];
    }

    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    jwt.verify(token, SECRET_KEY, (err: any, user: any) => {
        if (err) return res.status(403).json({ error: 'Forbidden' });
        req.user = user;
        next();
    });
};

export const requireCommittee = async (req: any, res: any, next: any) => {
    // The root account cannot be demoted. Retaining this fast path also keeps
    // authorization available if a transient database failure affects an admin.
    const isRootAdmin = req.user.role === 'committee' && (req.user.email || '').toLowerCase() === ROOT_ADMIN_EMAIL;
    if (isRootAdmin) return next();

    // Committee status is mutable, so use the database as the source of truth.
    // This also admits members promoted since their current JWT was issued.
    // Any database error denies access rather than silently trusting stale data.
    const user = await dbGet<{ id: string }>(
        'SELECT id FROM users WHERE id = ? AND (role = "committee" OR committeeRole IS NOT NULL)',
        [req.user.id]
    ).catch(() => undefined);
    if (user) return next();

    const junctionRow = await dbGet('SELECT userId FROM committee_roles WHERE userId = ? LIMIT 1', [req.user.id]).catch(
        () => undefined
    );
    if (junctionRow) return next();

    res.status(403).json({ error: 'Requires committee privileges' });
};

export const requireKitSec = async (req: any, res: any, next: any) => {
    // Fetch the latest role fields from DB in case the token is stale.
    const user = await dbGet('SELECT role, committeeRole, email FROM users WHERE id = ?', [req.user.id]).catch(
        () => undefined
    );
    if (!user) return res.status(403).json({ error: 'Unauthorized' });

    // Root admin or Kit & Safety Sec can pass
    const isRootAdmin = user.role === 'committee' && (user.email || '').toLowerCase() === ROOT_ADMIN_EMAIL;
    if (isRootAdmin || user.committeeRole === 'Kit & Safety Sec') return next();

    res.status(403).json({ error: 'Requires Kit & Safety Sec privileges' });
};

/**
 * Is this user a committee admin *right now*? Reads the database, not the JWT: a token
 * stays valid for 24h, so a just-demoted member must not keep powers until it expires.
 * Narrow test (role = 'committee') matching the checks it replaces.
 */
export async function isCommitteeNow(userId: string): Promise<boolean> {
    const row = await dbGet<{ id: string }>("SELECT id FROM users WHERE id = ? AND role = 'committee'", [userId]).catch(
        () => undefined
    );
    return !!row;
}

/** Holds any committee position right now (role, legacy committeeRole, or committee_roles row). */
export async function holdsCommitteePositionNow(userId: string): Promise<boolean> {
    const row = await dbGet<{ id: string }>(
        `SELECT id FROM users WHERE id = ? AND (role = 'committee' OR committeeRole IS NOT NULL
             OR EXISTS (SELECT 1 FROM committee_roles WHERE userId = users.id))`,
        [userId]
    ).catch(() => undefined);
    return !!row;
}
