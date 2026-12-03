// The age of this local installation is the only profile-derived value the promotions endpoint needs.
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-file.ts';

export const DAY_MS = 86_400_000;
export const MAX_INSTALL_DAYS = 36_500;

/** Called under the single-instance lock, even when Overview is never opened. Upgrades retain the same profile. */
export function promotionInstallTime(profile: string, now = Date.now()): number | null {
  const file = join(profile, 'installed-at');
  try {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const directory = lstatSync(profile);
    if (!directory.isDirectory()) return null;
    const stored = lstatSync(file, { throwIfNoEntry: false });
    if (stored) {
      if (!stored.isFile() || stored.size > 18) return null;
      const stamp = readFileSync(file, 'utf8');
      if (!/^[1-9]\d{0,15}\n?$/.test(stamp)) return null;
      const time = Number(stamp);
      return Number.isSafeInteger(time) ? time : null;
    }
    // Existing installations predate this marker. The Chromium profile survives upgrades, and the updater's
    // install-id was written once. Consult only its timestamps; never read or transmit the identifier.
    const legacy = lstatSync(join(profile, 'install-id'), { throwIfNoEntry: false });
    const candidates = [now, directory.birthtimeMs];
    if (legacy?.isFile()) candidates.push(legacy.birthtimeMs, legacy.mtimeMs);
    const first = Math.floor(Math.min(...candidates.filter(time => time > 0 && Number.isFinite(time))));
    writeFileAtomic(file, first + '\n');
    return first;
  } catch {
    // An unreadable profile must not interrupt startup or send an estimated age.
    return null;
  }
}
