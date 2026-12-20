import { type CodeownersRule, parseCodeowners } from "../../codeowners.js";

/**
 * The CODEOWNERS comparison of rule P13. Conservative: the only change that is not a loosening is adding owners to a
 * rule line whose pattern and place stay as they were; blank lines and comments are ignored. Any other change (a rule
 * added, removed, moved or re-patterned, an owner removed) can hand a path to fewer or other owners, since the last
 * matching line wins. A deleted CODEOWNERS counts, and so does an added one: GitHub reads only the first CODEOWNERS it
 * finds (`.github/`, the root, `docs/`), so a new file can replace the one in force. A rule line with white space other
 * than a space or a tab in it (a no-break space, U+FEFF) may split into owners differently for GitHub than here, and a
 * line with U+0085, U+2028 or U+2029 in it may be two lines to GitHub, comment or not: such a line passes only when its
 * text is the same on both sides, at the same place. Nothing here returns file text.
 */

/** The fixed words of a CODEOWNERS loosening. */
export const CODEOWNERS_WIDENINGS = ["file added", "rules changed", "file deleted"] as const;
export type CodeownersWidening = (typeof CODEOWNERS_WIDENINGS)[number];

/** The owners of a rule as GitHub compares them: without letter case. */
const ownerSet = (rule: CodeownersRule): Set<string> => new Set(rule.owners.map((owner) => owner.toLowerCase()));

/** The loosenings of a CODEOWNERS file from base to head; null text is a file absent on that side. */
export function codeownersWidenings(base: string | null, head: string | null): CodeownersWidening[] {
  if (base === null && head === null) return [];
  if (base === null) return ["file added"];
  if (head === null) return ["file deleted"];
  const before = parseCodeowners(base);
  const after = parseCodeowners(head);
  if (before.length !== after.length) return ["rules changed"];
  for (let i = 0; i < before.length; i++) {
    const b = before[i] as CodeownersRule;
    const a = after[i] as CodeownersRule;
    if (a.opaque || b.opaque) {
      if (a.raw !== b.raw) return ["rules changed"];
      continue;
    }
    if (a.pattern !== b.pattern) return ["rules changed"];
    const owners = ownerSet(a);
    for (const owner of ownerSet(b)) if (!owners.has(owner)) return ["rules changed"];
  }
  return [];
}
