import { underDomain } from '../main/browser-cookies.ts';
import type { BrowserSignIns, ProfileSite } from '../shared/contract.ts';

export type SiteReview = { profile: string; label: string; rows: ProfileSite[] };

export function activeReview(
  review: SiteReview | undefined,
  profile: unknown,
  state: BrowserSignIns,
  authorizedUntil: number,
) {
  if (!review || review.profile !== profile || state.unavailable || Date.now() >= authorizedUntil) return;
  const selected = state.profiles.find((p) => p.id === profile);
  return selected && selected.browser + ' · ' + selected.profile === review.label ? review : undefined;
}

// A click on a reviewed site never authorizes an arbitrary parent or child domain.
export function canExcludeSite(review: SiteReview, domain: unknown) {
  return review.rows.some((row) => row.site === domain && !row.excluded);
}

// A name without a dot would cover every site under a top-level domain.
export function canExcludeDomain(domain: string) {
  return domain === 'localhost' || /[.[]/.test(domain);
}

// Keep the reviewed counts. Import still compares them with a fresh read after confirmation.
export function applySiteRules(rows: ProfileSite[], state: BrowserSignIns): ProfileSite[] {
  const imported = new Set(state.sites.map((s) => s.site));
  return rows.map((row) => ({
    ...row,
    excluded: state.excluded.some((rule) => underDomain(row.site, rule)),
    imported: imported.has(row.site),
  }));
}
