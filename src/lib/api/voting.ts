import { apiFetch } from './http';

export interface Candidate {
    id: string;
    name: string;
    manifesto: string;
    role: string;
    presentationLink?: string;
    /** null while voting is open (counts are hidden until it closes) */
    voteCount: number | null;
}

export interface Referendum {
    id: string;
    title: string;
    description: string;
    createdAt: number;
    /** Tallies are null while voting is open. */
    yesCount: number | null;
    noCount: number | null;
    abstainCount: number | null;
    myVote?: 'yes' | 'no' | 'abstain';
}

export interface VotingStatus {
    hasVoted: boolean;
    /** position (role title) -> candidate id this member voted for */
    votedRoles: Record<string, string>;
    isCandidate: boolean;
    candidateRole?: string;
    /** active membership required to vote */
    eligibleToVote: boolean;
    electionsOpen: boolean;
}

export const votingApi = {
    async getCandidates(): Promise<Candidate[]> {
        return apiFetch('/api/voting/candidates');
    },

    async applyCandidate(manifesto: string, role: string, presentationLink?: string) {
        return apiFetch('/api/voting/apply', {
            method: 'POST',
            body: JSON.stringify({ manifesto, role, presentationLink })
        });
    },

    async getStatus(): Promise<VotingStatus> {
        return apiFetch('/api/voting/status');
    },

    async castVote(candidateId: string) {
        return apiFetch('/api/voting/vote', {
            method: 'POST',
            body: JSON.stringify({ candidateId })
        });
    },

    async withdrawCandidate() {
        return apiFetch('/api/voting/withdraw', { method: 'POST' });
    },

    async resetElections() {
        return apiFetch('/api/voting/reset', { method: 'POST' });
    },

    async getReferendums(): Promise<Referendum[]> {
        return apiFetch('/api/voting/referendums');
    },

    async createReferendum(title: string, description: string) {
        return apiFetch('/api/voting/referendums', {
            method: 'POST',
            body: JSON.stringify({ title, description })
        });
    },

    async deleteReferendum(id: string) {
        return apiFetch(`/api/voting/referendums/${id}`, { method: 'DELETE' });
    },

    async voteReferendum(id: string, choice: 'yes' | 'no' | 'abstain') {
        return apiFetch(`/api/voting/referendums/${id}/vote`, {
            method: 'POST',
            body: JSON.stringify({ choice })
        });
    }
};
