import { describe, expect, it, vi } from "vitest";
import { createGitHubApi, type GitHubApiOptions } from "../src/api.js";

const REPO = { owner: "acme", repo: "demo" };

function fakeOctokit() {
  return {
    rest: {
      repos: { compareCommitsWithBasehead: vi.fn(async () => ({ data: "diff text" })) },
      users: { getAuthenticated: vi.fn(async () => ({ data: { login: "me" } })) },
      pulls: {
        get: vi.fn(async () => ({ data: { base: { sha: "b".repeat(40) }, head: { sha: "h".repeat(40) } } })),
      },
      git: {
        getTree: vi.fn(async () => ({
          data: {
            truncated: false,
            tree: [
              { path: "src", type: "tree" },
              { path: "src/a.ts", type: "blob" },
              { path: "vendor/lib", type: "commit" },
              { path: "AGENTS.md", type: "blob" },
            ],
          },
        })),
      },
      issues: {
        listComments: vi.fn(),
        createComment: vi.fn(async () => ({ data: { user: { login: "me" } } })),
        updateComment: vi.fn(async () => ({})),
        deleteComment: vi.fn(async () => ({})),
      },
    },
    paginate: vi.fn(async () => [{ id: 1 }]),
  };
}

function options(token: string) {
  const octokit = fakeOctokit();
  const getOctokit = vi.fn(() => octokit);
  const repo = vi.fn(() => REPO);
  // The fake Octokit is deliberately partial (only the calls createGitHubApi makes), so it is cast.
  const opts = { token, repo, getOctokit } as unknown as GitHubApiOptions;
  return { opts, octokit, getOctokit, repo };
}

describe("createGitHubApi", () => {
  it("builds no client and reads no repo context until a call is made", () => {
    const { opts, getOctokit, repo } = options("");
    createGitHubApi(opts);
    expect(getOctokit).not.toHaveBeenCalled();
    expect(repo).not.toHaveBeenCalled();
  });

  it("rejects every call with a clear error when the token is empty", async () => {
    const { opts, getOctokit } = options("");
    const api = createGitHubApi(opts);
    const empty = "the github-token input is empty";
    await expect(api.compareDiff("a...b")).rejects.toThrow(empty);
    await expect(api.viewerLogin()).rejects.toThrow(empty);
    await expect(api.listComments(7)).rejects.toThrow(empty);
    await expect(api.createComment(7, "x")).rejects.toThrow(empty);
    await expect(api.updateComment(1, "x")).rejects.toThrow(empty);
    await expect(api.deleteComment(1)).rejects.toThrow(empty);
    expect(getOctokit).not.toHaveBeenCalled();
  });

  it("builds the client once, on first use, with the token and repo", async () => {
    const { opts, octokit, getOctokit } = options("t0ken");
    const api = createGitHubApi(opts);
    expect(await api.compareDiff("a...b")).toBe("diff text");
    expect(octokit.rest.repos.compareCommitsWithBasehead).toHaveBeenCalledWith({
      ...REPO,
      basehead: "a...b",
      mediaType: { format: "diff" },
    });
    expect(await api.viewerLogin()).toBe("me");
    expect(await api.listComments(7)).toEqual([{ id: 1 }]);
    expect(await api.createComment(7, "body")).toBe("me");
    await api.updateComment(1, "body");
    await api.deleteComment(2);
    expect(octokit.rest.issues.createComment).toHaveBeenCalledWith({ ...REPO, issue_number: 7, body: "body" });
    expect(octokit.rest.issues.updateComment).toHaveBeenCalledWith({ ...REPO, comment_id: 1, body: "body" });
    expect(octokit.rest.issues.deleteComment).toHaveBeenCalledWith({ ...REPO, comment_id: 2 });
    expect(getOctokit).toHaveBeenCalledTimes(1);
    expect(getOctokit).toHaveBeenCalledWith("t0ken");
  });

  it("rejects the pull request and tree reads with a clear error when the token is empty", async () => {
    const { opts, getOctokit } = options("");
    const api = createGitHubApi(opts);
    const empty = "the github-token input is empty";
    await expect(api.getPullRequest(42)).rejects.toThrow(empty);
    await expect(api.listTree("a".repeat(40))).rejects.toThrow(empty);
    expect(getOctokit).not.toHaveBeenCalled();
  });

  it("reads a pull request's base and head SHAs", async () => {
    const { opts, octokit } = options("t0ken");
    expect(await createGitHubApi(opts).getPullRequest(42)).toEqual({
      baseSha: "b".repeat(40),
      headSha: "h".repeat(40),
    });
    expect(octokit.rest.pulls.get).toHaveBeenCalledWith({ ...REPO, pull_number: 42 });
  });

  it("lists the blob paths of a tree recursively and reports whether it was truncated", async () => {
    const { opts, octokit } = options("t0ken");
    const api = createGitHubApi(opts);
    expect(await api.listTree("c".repeat(40))).toEqual({ paths: ["src/a.ts", "AGENTS.md"], truncated: false });
    expect(octokit.rest.git.getTree).toHaveBeenCalledWith({ ...REPO, tree_sha: "c".repeat(40), recursive: "1" });

    octokit.rest.git.getTree.mockResolvedValueOnce({ data: { truncated: true, tree: [] } });
    expect(await api.listTree("c".repeat(40))).toEqual({ paths: [], truncated: true });
  });

  it("names the symbolic links and submodules of a tree by their modes", async () => {
    const { opts, octokit } = options("t0ken");
    const tree = [
      { path: ".claude", type: "tree", mode: "040000" },
      { path: "AGENTS.md", type: "blob", mode: "100644" },
      { path: "CLAUDE.md", type: "blob", mode: "120000" },
      { path: "shared/skills", type: "commit", mode: "160000" },
    ];
    octokit.rest.git.getTree.mockResolvedValueOnce({ data: { truncated: false, tree } });
    expect(await createGitHubApi(opts).listTree("c".repeat(40))).toEqual({
      paths: ["AGENTS.md", "CLAUDE.md"],
      truncated: false,
      links: new Map([
        ["CLAUDE.md", "symlink"],
        ["shared/skills", "submodule"],
      ]),
    });
  });

  it("reads a pull request's author and labels for the accept label", async () => {
    const { opts, octokit } = options("tok");
    const author = { login: "Author-1", type: "User" };
    const labels = [{ name: "pharn/accepted" }];
    octokit.rest.pulls.get.mockResolvedValueOnce({ data: { user: author, labels } } as never);
    await expect(createGitHubApi(opts).getPullRequestSignoff(42)).resolves.toEqual({ author, labels });
    expect(octokit.rest.pulls.get).toHaveBeenCalledWith({ ...REPO, pull_number: 42 });
  });

  it("reads the description for the task contract without keeping it, so the accept label sees the labels of its own time", async () => {
    const { opts, octokit } = options("tok");
    const author = { login: "Author-1", type: "User" };
    const before = { user: author, labels: [{ name: "pharn/accepted" }], body: "text" };
    octokit.rest.pulls.get.mockResolvedValueOnce({ data: before } as never);
    // A reviewer took the label off while the contract was asked for.
    octokit.rest.pulls.get.mockResolvedValueOnce({ data: { ...before, labels: [] } } as never);
    const api = createGitHubApi(opts);
    await expect(api.getPullRequestBody?.(42)).resolves.toBe("text");
    await expect(api.getPullRequestSignoff(42)).resolves.toEqual({ author, labels: [] });
    expect(octokit.rest.pulls.get).toHaveBeenCalledTimes(2);
  });

  it("reads the description from the GET a pr-number run has already made", async () => {
    const { opts, octokit } = options("tok");
    const data = { base: { sha: "b" }, head: { sha: "h" }, user: null, labels: [], body: "text" };
    octokit.rest.pulls.get.mockResolvedValueOnce({ data } as never);
    const api = createGitHubApi(opts);
    await api.getPullRequest(42);
    await expect(api.getPullRequestBody?.(42)).resolves.toBe("text");
    expect(octokit.rest.pulls.get).toHaveBeenCalledTimes(1);
  });

  it("lists one page of 100 issue events and reads whether a next page exists from the link header", async () => {
    const { opts, octokit } = options("tok");
    const listEvents = vi.fn();
    (octokit.rest.issues as Record<string, unknown>).listEvents = listEvents;
    const api = createGitHubApi(opts);
    const events = [{ event: "labeled", label: { name: "pharn/accepted" } }];
    listEvents.mockResolvedValueOnce({
      data: events,
      headers: { link: '<https://api.github.com/x?page=3>; rel="next", <https://api.github.com/x?page=9>; rel="last"' },
    });
    await expect(api.listIssueEvents(42, 2)).resolves.toEqual({ events, hasNext: true });
    expect(listEvents).toHaveBeenCalledWith({ ...REPO, issue_number: 42, per_page: 100, page: 2 });

    listEvents.mockResolvedValueOnce({ data: [], headers: { link: '<https://api.github.com/x?page=1>; rel="prev"' } });
    await expect(api.listIssueEvents(42, 3)).resolves.toEqual({ events: [], hasNext: false });
    listEvents.mockResolvedValueOnce({ data: [], headers: {} });
    await expect(api.listIssueEvents(42, 4)).resolves.toEqual({ events: [], hasNext: false });
  });

  it("lists the pull requests of a commit and reads whether a next page exists from the link header", async () => {
    const { opts, octokit } = options("tok");
    const list = vi.fn();
    (octokit.rest.repos as Record<string, unknown>).listPullRequestsAssociatedWithCommit = list;
    const api = createGitHubApi(opts);
    const sha = "c".repeat(40);
    const pulls = [{ number: 7 }];
    list.mockResolvedValueOnce({ data: pulls, headers: {} });
    await expect(api.listCommitPullRequests?.(sha)).resolves.toEqual({ pulls, hasNext: false });
    expect(list).toHaveBeenCalledWith({ ...REPO, commit_sha: sha, per_page: 100 });

    list.mockResolvedValueOnce({ data: pulls, headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } });
    await expect(api.listCommitPullRequests?.(sha)).resolves.toEqual({ pulls, hasNext: true });
  });

  it("rejects the commit's pull request list with a clear error when the token is empty", async () => {
    const { opts } = options("");
    await expect(createGitHubApi(opts).listCommitPullRequests?.("c".repeat(40))).rejects.toThrow(
      "the github-token input is empty",
    );
  });

  it("reads where a pull request's head is from the copy of the pull request it holds", async () => {
    const { opts, octokit } = options("tok");
    const head = { ref: "feature", sha: "h".repeat(40), repo: { name: "demo-fork", owner: { login: "fork-owner" } } };
    octokit.rest.pulls.get.mockResolvedValueOnce({ data: { user: null, labels: [], head } } as never);
    const api = createGitHubApi(opts);
    await api.getPullRequestSignoff(42);
    await expect(api.getPullRequestHead?.(42)).resolves.toEqual({
      owner: "fork-owner",
      repo: "demo-fork",
      ref: "feature",
      sha: "h".repeat(40),
    });
    expect(octokit.rest.pulls.get).toHaveBeenCalledTimes(1);
  });

  it("names no head repository for a pull request whose fork is gone", async () => {
    const { opts, octokit } = options("tok");
    const head = { ref: "feature", sha: "h".repeat(40), repo: null };
    octokit.rest.pulls.get.mockResolvedValueOnce({ data: { head } } as never);
    await expect(createGitHubApi(opts).getPullRequestHead?.(42)).resolves.toEqual({
      owner: undefined,
      repo: undefined,
      ref: "feature",
      sha: "h".repeat(40),
    });
  });

  it("lists the newest 100 changes of one branch of the repository it is given", async () => {
    const { opts, octokit } = options("tok");
    const list = vi.fn();
    (octokit.rest.repos as Record<string, unknown>).listActivities = list;
    const activity = [{ after: "h".repeat(40), ref: "refs/heads/feature", timestamp: "2026-10-20T09:30:00Z" }];
    list.mockResolvedValueOnce({ data: activity, headers: { link: '<https://api.github.com/x?after=y>; rel="next"' } });
    const branch = { owner: "fork-owner", repo: "demo-fork", ref: "refs/heads/feature" };
    await expect(createGitHubApi(opts).listRefActivity?.(branch)).resolves.toEqual({ activity });
    // The fork's repository, not the one the run is in; newest first, one page.
    expect(list).toHaveBeenCalledWith({ ...branch, direction: "desc", per_page: 100 });
  });

  it("rejects the head read and the branch's changes with a clear error when the token is empty", async () => {
    const { opts } = options("");
    const api = createGitHubApi(opts);
    const empty = "the github-token input is empty";
    await expect(api.getPullRequestHead?.(42)).rejects.toThrow(empty);
    await expect(api.listRefActivity?.({ owner: "acme", repo: "demo", ref: "refs/heads/feature" })).rejects.toThrow(
      empty,
    );
  });

  it("returns no login when /user is not readable", async () => {
    const { opts, octokit } = options("t0ken");
    octokit.rest.users.getAuthenticated.mockRejectedValueOnce(new Error("Resource not accessible by integration"));
    expect(await createGitHubApi(opts).viewerLogin()).toBeNull();
  });
});
