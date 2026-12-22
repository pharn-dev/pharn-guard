import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MESSAGE_FIXES } from "../src/fix/table.js";
import { decideContractApproval, needsDescriptionHistory, sameContract } from "../src/spec/approval.js";
import { readDescriptionContract } from "../src/spec/block.js";
import { parseTaskContract } from "../src/spec/parse.js";
import { fixture } from "./helpers.js";

// CORE-476: a reviewer's approval of the task contract, decided from the pull request's events and the versions of its
// description. The fixtures have the shape a live read gave; what a pull request author could do with each is the point.

type Entry = { editedAt: string; deletedAt: string | null; diff: string | null };
interface History {
  author: { __typename: string; login: string } | null;
  body: string;
  lastEditedAt: string | null;
  userContentEdits: { pageInfo: { hasNextPage: boolean }; nodes: Entry[] } | null;
}
type Event = Record<string, unknown>;
interface Case {
  events: Event[];
  history: History;
}
const load = (name: string): Case => JSON.parse(fixture(`task-contract/approval/${name}.json`));
/** The decision when the description's current text is `body` (the history's own by default). */
const decide = ({ events, history }: { events: unknown; history: unknown }, body?: string) =>
  decideContractApproval({
    events,
    history,
    block: readDescriptionContract(body ?? (history as History).body),
  });
/** A fixture with one thing changed. */
function changed(name: string, change: (value: Case) => void): Case {
  const value = load(name);
  change(value);
  return value;
}
const STANDS = { state: "stands", by: "Reviewer-1" };
const unusable = (reason: string) => ({ state: "unusable", reason });
const at = (hour: number, second = 0) =>
  `2026-12-20T${String(hour).padStart(2, "0")}:00:${String(second).padStart(2, "0")}Z`;
const labelled = (extra: Event = {}): Event => ({
  id: 9,
  event: "labeled",
  actor: { login: "Reviewer-1", type: "User" },
  label: { name: "pharn/contract-approved" },
  created_at: at(10),
  ...extra,
});

describe("the fixtures", () => {
  it.each([
    ["stands", STANDS],
    ["widened", unusable("changed")],
    ["exchanged", unusable("changed")],
    ["relabelled-by-author", STANDS],
    ["label-from-bot", { state: "not-counted" }],
    ["unreadable-event", unusable("unreadable")],
    ["removed-by-reviewer", { state: "not-counted" }],
    ["no-contract-then", unusable("no-contract")],
  ])("%s", (name, expected) => {
    expect(decide(load(name))).toEqual(expected);
  });
});

describe("who applied the label", () => {
  it("the author's label alone does not count, whatever letter case GitHub gives the login or the label", () => {
    const own = changed("stands", ({ events }) => {
      events[2] = labelled({
        actor: { login: "OCTO-Author", type: "User" },
        label: { name: "PHARN/Contract-Approved" },
      });
    });
    expect(decide(own)).toEqual({ state: "not-counted" });
  });

  // GitHub records no `labeled` event for a label that is already there, so applying it alone would change nothing.
  it("a reviewer who removes the author's label and applies it again approves, as the hint and the docs say", () => {
    const value = changed("stands", ({ events }) => {
      events[2] = labelled({ actor: { login: "octo-author", type: "User" } });
    });
    expect(decide(value)).toEqual({ state: "not-counted" });
    value.events.push(labelled({ event: "unlabeled", created_at: at(12) }));
    expect(decide(value)).toBeUndefined();
    value.events.push(labelled({ created_at: at(13) }));
    expect(decide(value)).toEqual(STANDS);
    expect(MESSAGE_FIXES.TASK_CONTRACT_APPROVAL_IGNORED.hint).toContain(
      "remove `pharn/contract-approved` first and then apply it again",
    );
    const docs = readFileSync(new URL("../../../docs/checks/spec.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(docs).toContain("a reviewer removes the label first and then applies it again");
  });

  it("a label that is gone says nothing: the author's, a bot's, or a reviewer's that a reviewer removed", () => {
    for (const actor of [
      { login: "octo-author", type: "User" },
      { login: "claude[bot]", type: "Bot" },
      { login: "Reviewer-2", type: "User" },
    ]) {
      const events = [labelled({ actor }), labelled({ event: "unlabeled", actor, created_at: at(11) })];
      expect(decide({ ...load("stands"), events })).toBeUndefined();
    }
    expect(decide({ ...load("stands"), events: [] })).toBeUndefined();
  });

  it("neither the author nor a bot can end a reviewer's approval by removing the label", () => {
    for (const actor of [
      { login: "octo-author", type: "User" },
      { login: "claude[bot]", type: "Bot" },
    ]) {
      const value = changed("stands", ({ events }) => {
        events.push(labelled({ event: "unlabeled", actor, created_at: at(12) }));
      });
      expect(decide(value)).toEqual(STANDS);
    }
  });

  it("a push or a force push after the label does not end it", () => {
    const value = changed("stands", ({ events }) => {
      events.push({ id: 10, event: "head_ref_force_pushed", actor: null, created_at: at(12) });
    });
    expect(decide(value)).toEqual(STANDS);
  });

  it("an author that is no user is nobody's name: GraphQL gives a bot's login without [bot]", () => {
    const bot = changed("stands", ({ history }) => {
      history.author = { __typename: "Bot", login: "Reviewer-1" };
    });
    expect(decide(bot)).toEqual(STANDS);
  });

  it.each<[string, (value: Case) => unknown]>([
    ["the author is a deleted account", ({ history }) => Object.assign(history, { author: null })],
    ["the author has no type", ({ history }) => Object.assign(history, { author: { login: "x" } as never })],
    ["the label's user has no login", ({ events }) => events.splice(2, 1, labelled({ actor: { type: "User" } }))],
    ["the login is no login", ({ events }) => events.splice(2, 1, labelled({ actor: { type: "User", login: "a b" } }))],
    ["the label has no name", ({ events }) => events.splice(2, 1, labelled({ label: {} }))],
    ["an event is no object", ({ events }) => events.push("x" as never)],
    ["the label has no time", ({ events }) => events.splice(2, 1, labelled({ created_at: null }))],
  ])("unreadable when %s", (_name, change) => {
    expect(decide(changed("stands", change))).toEqual(unusable("unreadable"));
  });

  it("an event that cannot be read counts only when it is newer than the decision", () => {
    const older = changed("stands", ({ events }) => {
      events.unshift({ event: "labeled", label: null });
    });
    expect(decide(older)).toEqual(STANDS);
  });

  it("no list of events, or no history, is unreadable", () => {
    const { events, history } = load("stands");
    expect(decide({ events: undefined, history })).toEqual(unusable("unreadable"));
    expect(decideContractApproval({ events, history: undefined, block: { kind: "none" } })).toEqual(
      unusable("unreadable"),
    );
  });
});

describe("the history is asked for only when a user used the label", () => {
  it.each([
    ["stands", true],
    ["removed-by-reviewer", true],
    ["label-from-bot", false],
  ])("%s: %s", (name, needed) => {
    expect(needsDescriptionHistory(load(name).events)).toBe(needed);
  });

  it("not for other labels, no events or no list", () => {
    for (const events of [[], undefined, "x", [labelled({ label: { name: "bug" } })]]) {
      expect(needsDescriptionHistory(events)).toBe(false);
    }
  });
});

describe("the description at the label's time", () => {
  it("the block deleted, or broken, after the approval is a change", () => {
    const value = load("stands");
    expect(decide(value, "Nothing here.")).toEqual(unusable("changed"));
    expect(decide(value, "```pharn-task-contract\n{\n```\n")).toEqual(unusable("changed"));
  });

  it("a contract changed between the run's two reads of the description is a change, other text is not", () => {
    const approved = load("stands").history.body;
    // The run read the approved block; the history, read later, already holds the wider one.
    expect(decide(load("widened"), approved)).toEqual(unusable("changed"));
    const deleted = changed("stands", ({ history }) => {
      history.body = "Nothing here.";
      const [newest] = history.userContentEdits?.nodes ?? [];
      if (newest === undefined) throw new Error("no entry");
      newest.diff = history.body;
    });
    expect(decide(deleted, approved)).toEqual(unusable("changed"));
    expect(decide(load("stands"), `${approved}\nMore words.\n`)).toEqual(STANDS);
  });

  it("an edit in the same second as the label counts as made after it", () => {
    const value = load("widened");
    const [wide] = value.history.userContentEdits?.nodes ?? [];
    if (wide === undefined) throw new Error("no entry");
    wide.editedAt = value.history.lastEditedAt = at(10);
    expect(decide(value)).toEqual(unusable("changed"));
    // One second earlier it was what the reviewer saw.
    wide.editedAt = value.history.lastEditedAt = "2026-12-20T09:59:59Z";
    expect(decide(value)).toEqual(STANDS);
  });

  it("a description that was last edited before the label needs no entry", () => {
    const value = changed("widened", ({ history }) => {
      history.lastEditedAt = at(9);
      history.userContentEdits = null;
    });
    expect(decide(value)).toEqual(STANDS);
  });

  it.each<[string, (history: History, nodes: Entry[]) => unknown]>([
    ["the approved version was deleted", (_h, nodes) => Object.assign(nodes[1] as Entry, { deletedAt: at(12) })],
    ["the approved version has no text", (_h, nodes) => Object.assign(nodes[1] as Entry, { diff: null })],
    ["the newest entry is not the body", (_h, nodes) => Object.assign(nodes[0] as Entry, { diff: "- a\n+ b" })],
    ["the newest entry has another time", (_h, nodes) => Object.assign(nodes[0] as Entry, { editedAt: at(13) })],
    ["the entries rise", (_h, nodes) => nodes.reverse()],
    ["a time cannot be read", (_h, nodes) => Object.assign(nodes[2] as Entry, { editedAt: "yesterday" })],
    ["there is no entry", (_h, nodes) => nodes.splice(0)],
    ["the entries are missing", (h) => Object.assign(h, { userContentEdits: null })],
    ["the body is no text", (h) => Object.assign(h, { body: null as never })],
    ["the last edit cannot be read", (h) => Object.assign(h, { lastEditedAt: undefined as never })],
    ["it was never edited and has entries", (h) => Object.assign(h, { lastEditedAt: null })],
    ["no version is older than the label", (_h, nodes) => nodes.splice(1)],
  ])("unreadable when %s", (_name, change) => {
    const value = load("stands");
    const { body } = value.history;
    change(value.history, value.history.userContentEdits?.nodes ?? []);
    expect(decide(value, body)).toEqual(unusable("unreadable"));
  });

  // Open with a wide contract, get a narrow one approved, edit until GitHub drops the approved version (it keeps the
  // original and the 99 newest), then restore the wide one. Reading on would find the original and call it approved.
  it("a full list whose oldest entry is the answer is unreadable: the approved version may have been dropped", () => {
    const value = load("widened");
    const wide = value.history.body;
    const edited = (i: number): Entry => ({
      editedAt: `2026-12-20T11:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      deletedAt: null,
      diff: wide,
    });
    const versions = (n: number, hasNextPage = false): Case => {
      const nodes = Array.from({ length: n - 1 }, (_, i) => edited(i)).reverse();
      nodes.push({ editedAt: at(8), deletedAt: null, diff: wide });
      const lastEditedAt = nodes[0]?.editedAt ?? null;
      return {
        events: value.events,
        history: { ...value.history, lastEditedAt, userContentEdits: { pageInfo: { hasNextPage }, nodes } },
      };
    };
    expect(decide(versions(100))).toEqual(unusable("unreadable"));
    expect(decide(versions(50, true))).toEqual(unusable("unreadable"));
    // Below the cap nothing was dropped, so the original is what the reviewer saw.
    expect(decide(versions(99))).toEqual(STANDS);
    // A full list that still holds a newer version from before the label is whole around it.
    const kept = versions(100);
    const nodes = kept.history.userContentEdits?.nodes ?? [];
    nodes.splice(98, 1, { editedAt: at(9), deletedAt: null, diff: load("stands").history.body });
    expect(decide(kept)).toEqual(unusable("changed"));
  });
});

describe("the same contract", () => {
  const base = JSON.parse(fixture("task-contract/valid/all-fields.json"));
  const documentOf = (value: unknown) => {
    const parsed = parseTaskContract(JSON.stringify(value));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.problem));
    return parsed.document;
  };
  const same = (change: object) => sameContract(documentOf(base), documentOf({ ...base, ...change }));

  it("does not depend on the order of a list, or on fields that bind nothing", () => {
    expect(
      same({
        criteria: base.criteria.map((c: { tests: string[] }) => ({ ...c, tests: [...c.tests].reverse() })).reverse(),
        allowed_paths: [...base.allowed_paths].reverse(),
        unassigned_tests: ["another::test"],
        tests_declared_by: "agent",
        task: { id: base.task.id },
      }),
    ).toBe(true);
  });

  it.each<[string, object]>([
    ["the task", { task: { id: "T-2" } }],
    [
      "a criterion's text",
      { criteria: base.criteria.map((c: object, i: number) => (i ? c : { ...c, text: "Other." })) },
    ],
    ["a criterion's id", { criteria: base.criteria.map((c: object, i: number) => (i ? c : { ...c, id: "AC9" })) }],
    ["a criterion's tests", { criteria: base.criteria.map((c: object, i: number) => (i ? c : { ...c, tests: [] })) }],
    ["one criterion fewer", { criteria: base.criteria.slice(1) }],
    ["the allowed paths", { allowed_paths: [...base.allowed_paths, "x"] }],
    ["no allowed paths", { allowed_paths: undefined }],
    ["the protected paths", { protected_paths: undefined }],
  ])("%s differs", (_name, change) => {
    expect(same(change)).toBe(false);
  });

  it("a whole contract is not the id of its task", () => {
    const reference = documentOf({ schema: base.schema, task: { id: base.task.id } });
    expect(sameContract(documentOf(base), reference)).toBe(false);
    expect(sameContract(reference, reference)).toBe(true);
  });
});
