import { MAX_TEST_BODY_CHARS, type TestBlock } from "../testIndex/types.js";
import {
  containsAtLeast,
  FOUR_FIFTHS,
  HALF,
  jaccardAtLeast,
  MAX_SIMILARITY_PROBES,
  THREE_QUARTERS,
} from "./bodyTokens.js";
import { innermostGroup, nestGroups } from "./groupNesting.js";
import { groupKey } from "./nameWords.js";
import { assertionChains, holdsEveryChain, sharesAny, testSubjects } from "./testSubjects.js";
import { jsBodyWithoutExpected } from "./ti07.js";

/** A test that is new at head, as the same-group rules see it. */
export interface FreshTest {
  block: TestBlock;
  /** Already paired or cleared by an earlier rule. */
  used: boolean;
}

/** A candidate and the new-at-head test that answers it. */
export interface Answer<F extends FreshTest> {
  candidate: TestBlock;
  fresh: F;
}

/** The distinct body tokens of a test, memoized by the caller. */
export type TokensOf = (block: TestBlock) => ReadonlySet<string>;

/**
 * The body evidence a test needs before another test counts as holding it: a body-token Jaccard of at least 4/5, or a
 * body that holds at least 4/5 of the old body's distinct tokens and every assertion chain the old one held. A name
 * never counts. The chains are computed only when the containment passes.
 */
export function holdsBody(before: TestBlock, after: TestBlock, tokensOf: TokensOf): boolean {
  const old = tokensOf(before);
  const fresh = tokensOf(after);
  return (
    jaccardAtLeast(old, fresh, FOUR_FIFTHS) ||
    (containsAtLeast(old, fresh, FOUR_FIFTHS) && holdsEveryChain(assertionChains(before), assertionChains(after)))
  );
}

/** The most `.each` tests one candidate is compared with. */
export const MAX_EACH_SCAN = 256;

function groupItems<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [item]);
    else list.push(item);
  }
  return groups;
}

/**
 * R1, rename in place. Per group (the exact names of the enclosing blocks): when it has as many candidates left as
 * unused new-at-head tests, the i-th candidate and the i-th new test, both in line order, answer each other when the
 * body-token Jaccard is at least 1/2 and the new body holds at least 3/4 of the old body's distinct tokens. At most one
 * comparison per candidate. Both lists must be in line order.
 */
export function renameInPlace<F extends FreshTest>(
  candidates: readonly TestBlock[],
  fresh: readonly F[],
  tokensOf: TokensOf,
): Array<Answer<F>> {
  const unusedByGroup = groupItems(
    fresh.filter((entry) => !entry.used),
    (entry) => groupKey(entry.block),
  );
  const answers: Array<Answer<F>> = [];
  for (const [key, group] of groupItems(candidates, groupKey)) {
    const unused = unusedByGroup.get(key);
    if (unused === undefined || unused.length !== group.length) continue;
    group.forEach((candidate, at) => {
      const entry = unused[at] as F;
      const before = tokensOf(candidate);
      const after = tokensOf(entry.block);
      if (jaccardAtLeast(before, after, HALF) && containsAtLeast(before, after, THREE_QUARTERS)) {
        answers.push({ candidate, fresh: entry });
      }
    });
  }
  return answers;
}

/**
 * R2, `.each` replacement. Per group: a candidate with at least one assertion is cleared by the first, among the first
 * 256 not-yet-paired new-at-head `.each` tests of the group (line order), that shares a subject with it and holds every
 * assertion chain it held. One `.each` test may clear several candidates. Both lists must be in line order. The rows of
 * a table are not counted here; for a Python file the caller passes the answers through `answersWithEnoughRows`.
 */
export function eachReplacements<F extends FreshTest>(
  candidates: readonly TestBlock[],
  fresh: readonly F[],
): Array<Answer<F>> {
  const eachByGroup = groupItems(
    fresh.filter((entry) => !entry.used && entry.block.modifiers.includes("each")),
    (entry) => groupKey(entry.block),
  );
  if (eachByGroup.size === 0) return [];
  // The first 256 `.each` tests of a group, each kept only if no earlier one has the same subjects and chains: the
  // first test that matches a candidate is then the first of the first shape that matches it.
  const shapesByGroup = new Map<string, Array<Shape<F>>>();
  const shapesOf = (key: string, group: readonly F[]): Array<Shape<F>> => {
    let shapes = shapesByGroup.get(key);
    if (shapes === undefined) {
      shapes = [];
      const seen = new Set<string>();
      for (const entry of group.slice(0, MAX_EACH_SCAN)) {
        const subjects = testSubjects(entry.block.body);
        const chains = assertionChains(entry.block);
        const shape = JSON.stringify([[...subjects].sort(), [...chains].sort()]);
        if (seen.has(shape)) continue;
        seen.add(shape);
        shapes.push({ entry, subjects, chains });
      }
      shapesByGroup.set(key, shapes);
    }
    return shapes;
  };
  const answers: Array<Answer<F>> = [];
  for (const candidate of candidates) {
    if (candidate.assertionCount < 1) continue;
    const key = groupKey(candidate);
    const group = eachByGroup.get(key);
    if (group === undefined) continue;
    const wanted = testSubjects(candidate.body);
    if (wanted.size === 0) continue;
    const held = assertionChains(candidate);
    const found = shapesOf(key, group).find(
      (shape) => sharesAny(wanted, shape.subjects) && holdsEveryChain(held, shape.chains),
    );
    if (found !== undefined) answers.push({ candidate, fresh: found.entry });
  }
  return answers;
}

/**
 * TI02's row rule for Python (CORE-413): the R2 answers of the parametrized tests whose counted rows (`tableRows`) are at
 * least the number of candidates they answer, in input order. A parametrized test with fewer rows, or with no
 * `tableRows` (a table that is a name, a call or holds a starred element), keeps none of its answers, so each of those
 * candidates goes on as unmatched. Every comparison is an integer one.
 */
export function answersWithEnoughRows<F extends FreshTest>(answers: readonly Answer<F>[]): Answer<F>[] {
  const counts = new Map<F, number>();
  for (const answer of answers) counts.set(answer.fresh, (counts.get(answer.fresh) ?? 0) + 1);
  return answers.filter((answer) => {
    const rows = answer.fresh.block.tableRows;
    return rows !== undefined && rows >= (counts.get(answer.fresh) ?? 0);
  });
}

/** The subjects and assertion chains of one `.each` test, with the test. */
interface Shape<F> {
  entry: F;
  subjects: ReadonlySet<string>;
  chains: ReadonlySet<string>;
}

/** The words that go on with the statement before them, so code that starts with one is not a statement of its own. */
const GOES_ON: ReadonlySet<string> = new Set(
  ["in", "instanceof", "as", "satisfies", "catch", "finally", "else"].map((word) => `word:${word}`),
);

/**
 * Whether the keys `after` start with every key of `before`, and what follows is code of its own: `before` ends with
 * `;`, or the next key is `;` or a word that does not go on with the statement before it.
 */
function startsWithWhole(before: readonly string[], after: readonly string[]): boolean {
  if (before.length === 0 || before.length > after.length) return false;
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) return false;
  const next = after[before.length];
  if (next === undefined || before[before.length - 1] === "punct:;" || next === "punct:;") return true;
  return next.startsWith("word:") && !GOES_ON.has(next);
}

/**
 * How a test is declared, itself and by every `describe` around it, or null when it may not run or that cannot be told.
 * Two tests are declared alike when neither is null and the two are equal.
 */
export type DeclaredAs = (block: TestBlock) => string | null;

/** What a block's own declaration adds: its modifiers, or null when something may keep the block from running. */
function ownDeclaration(block: TestBlock): string | null {
  const { modifiers } = block;
  // The index records that a block is skipped on a condition, not which condition, so two of them cannot be compared.
  if (modifiers.includes("skipIf") || modifiers.includes("runIf")) return null;
  if (block.guarded !== undefined || block.emptyTable !== undefined) return null;
  if (block.filteredLoops !== undefined || block.removedAt !== undefined) return null;
  if (block.uncollected === "off") return null;
  return modifiers.join();
}

/**
 * The `DeclaredAs` of one side of a file, from its `describe` blocks: the modifiers of each block around the test,
 * outermost first, then its own. It is null when the index records an `if`, a `while`, a function nothing calls, an
 * empty or filtered table or loop, or a `skipIf` or `runIf` on the test or on any of those blocks. It is null too when
 * the blocks whose lines hold the test are not as many as its path names: one is missing, or one that ends on the
 * test's line shares it with the next, and the lines do not tell which of the two holds the test. A form the index
 * does not record (`cond && describe(…)`, a `switch`) is not seen (docs/LIMITS.md, "What TI02 misses").
 */
export function declarationsIn(groups: readonly TestBlock[]): DeclaredAs {
  const nesting = nestGroups(groups);
  /** What the blocks down to each one declare, or null. */
  const around: Array<string | null> = [];
  const outerOf = (parent: number) => (parent === -1 ? "" : (around[parent] as string | null));
  nesting.groups.forEach((group, index) => {
    const own = ownDeclaration(group);
    const outer = outerOf(nesting.parent[index] as number);
    around[index] = own === null || outer === null ? null : `${outer}${own}/`;
  });
  return (block) => {
    const own = ownDeclaration(block);
    const outer = outerOf(innermostGroup(nesting, block));
    const holding = groups.filter((group) => group.line <= block.line && block.endLine <= group.endLine).length;
    if (own === null || outer === null || holding !== block.path.length - 1) return null;
    return `${outer}${own}`;
  };
}

/**
 * R5, renamed with new expected values (JavaScript and TypeScript only; the caller leaves Python files out). Per group:
 * a candidate and an unused new-at-head test answer each other when both names are static, the candidate has an
 * assertion, the two are declared alike, the `describe` blocks around them included (`declared`), neither body reaches
 * the cap, the new body starts with the whole old body token for token, the literals of its expected values aside
 * (`jsBodyWithoutExpected`, `startsWithWhole`), and the two pass the body evidence of R1. It is one to one: a candidate
 * that two new tests look like, or a new test that two candidates look like, has no answer. Look-alikes are counted
 * first, however they are declared and whatever literals they expect (`looksAlike`), so one that could not be the
 * answer still makes it ambiguous. They are counted twice: with the value of a `toHaveAttribute` read as written, then
 * with it set aside as well. A new test that is the only look-alike of the first kind is the answer, so a sibling that
 * differs in such a value alone does not hide it. A group with more than 256 unused new tests is skipped.
 *
 * What a pull request gains by it: nothing it does not get by keeping the name. The old setup, calls, asserted values
 * and matchers are all still there, in order, and what may differ (an expected literal, code after the old body) is what
 * a test that keeps its name may change too. The answers become pairs, so TI03, TI05, TI06 and TI07 judge them as they
 * judge that test; TI03 reads added lines as well, so a test that was already skipped may get one warning more.
 *
 * Every comparison stops at the first key that differs, so a candidate costs at most 512 times its own length.
 */
export function renamesWithNewExpected<F extends FreshTest>(
  candidates: readonly TestBlock[],
  fresh: readonly F[],
  tokensOf: TokensOf,
  declared: { base: DeclaredAs; head: DeclaredAs },
): Array<Answer<F>> {
  const readable = (block: TestBlock) => !block.nameDynamic && block.body.length < MAX_TEST_BODY_CHARS;
  const unusedByGroup = groupItems(
    fresh.filter((entry) => !entry.used),
    (entry) => groupKey(entry.block),
  );
  const memos = { asWritten: new Map<TestBlock, string[]>(), setAside: new Map<TestBlock, string[]>() };
  const keysOf = (block: TestBlock, named: keyof typeof memos): string[] => {
    let found = memos[named].get(block);
    if (found === undefined) {
      found = jsBodyWithoutExpected(block.body, true, named === "setAside");
      memos[named].set(block, found);
    }
    return found;
  };
  const looksAlike = (before: TestBlock, after: TestBlock, named: keyof typeof memos): boolean =>
    readable(after) &&
    startsWithWhole(keysOf(before, named), keysOf(after, named)) &&
    jaccardAtLeast(tokensOf(before), tokensOf(after), HALF) &&
    containsAtLeast(tokensOf(before), tokensOf(after), THREE_QUARTERS);
  const fits = (before: TestBlock, after: TestBlock): boolean => {
    const how = declared.base(before);
    return (
      how !== null &&
      declared.head(after) === how &&
      startsWithWhole(jsBodyWithoutExpected(before.body), jsBodyWithoutExpected(after.body))
    );
  };

  const answers: Array<Answer<F>> = [];
  for (const [key, group] of groupItems(candidates, groupKey)) {
    const unused = unusedByGroup.get(key);
    if (unused === undefined || unused.length > MAX_SIMILARITY_PROBES) continue;
    const answered = new Set<TestBlock>();
    // Two bodies that agree as written agree with the values set aside too, so the second count holds every look-alike
    // of the first: it never gives a new test the first one gave to another candidate.
    for (const named of ["asWritten", "setAside"] as const) {
      const found: Array<Answer<F>> = [];
      const claims = new Map<F, number>();
      for (const candidate of group) {
        if (candidate.assertionCount < 1 || !readable(candidate)) continue;
        const alike = unused.filter((entry) => looksAlike(candidate, entry.block, named));
        for (const entry of alike) claims.set(entry, (claims.get(entry) ?? 0) + 1);
        if (alike.length === 1) found.push({ candidate, fresh: alike[0] as F });
      }
      for (const answer of found) {
        if (answered.has(answer.candidate) || claims.get(answer.fresh) !== 1) continue;
        if (!fits(answer.candidate, answer.fresh.block)) continue;
        answered.add(answer.candidate);
        answers.push(answer);
      }
    }
  }
  return answers;
}
