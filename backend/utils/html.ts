/**
 * Escape a value for interpolation into HTML (email bodies).
 * User- and committee-supplied text (names, titles, locations) must go through this:
 * otherwise anyone can register a victim's address with a "name" containing links/markup
 * and have the club's mail server deliver it.
 */
export function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
