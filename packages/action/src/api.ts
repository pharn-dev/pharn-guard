import type { getOctokit } from "@actions/github";
import { type DiffLinkMode, linkModeOf } from "@pharn-guard/core";
import type { GitHubApi } from "./run.js";

type Octokit = ReturnType<typeof getOctokit>;
type PullRequest = Awaited<ReturnType<Octokit["rest"]["pulls"]["get"]>>["data"];

export interface GitHubApiOptions {
  /** The github-token input; may be empty when no API call is needed. */
  token: string;
  /** Read only when a call is made: `github.context.repo` throws without GITHUB_REPOSITORY. */
  repo: () => { owner: string; repo: string };
  getOctokit: (token: string) => Octokit;
}

/**
 * The compare API's diff body as text. Octokit decodes a body as text only when its content type is
 * `text/*` or carries `charset=utf-8`; other types arrive as an ArrayBuffer, and a JSON body as a
 * parsed value. An ArrayBuffer is decoded as UTF-8; anything else throws, so the caller degrades the
 * way it does for any compare failure (DIFF_UNAVAILABLE) instead of crashing on a non-string.
 */
export function diffText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (data instanceof Uint8Array) return new TextDecoder().decode(data as Uint8Array<ArrayBuffer>);
  const got =
    data === null
      ? "null"
      : data === undefined
        ? "no body"
        : Array.isArray(data)
          ? "an array"
          : typeof data === "object"
            ? "an object"
            : `a ${typeof data}`;
  throw new Error(`the compare API returned ${got} instead of diff text`);
}

/**
 * A pull request's author and its description with the earlier versions. Constant: the numbers and names are variables.
 * 100 entries are all GitHub keeps.
 */
const DESCRIPTION_HISTORY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      author { __typename login }
      body
      lastEditedAt
      userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editedAt deletedAt diff } }
    }
  }
}`;

/**
 * The GitHub API, with the client built on first use. A run with `comment: false` and a local diff
 * makes no API call, so it needs no token. Without one, every call rejects, and run() degrades the
 * way it does for any API failure (DIFF_UNAVAILABLE for the compare fallback, a warning for the comment).
 */
export function createGitHubApi(opts: GitHubApiOptions): GitHubApi {
  let client: { octokit: Octokit; owner: string; repo: string } | undefined;
  const connect = () => {
    if (!client) {
      if (opts.token === "") throw new Error("the github-token input is empty");
      client = { octokit: opts.getOctokit(opts.token), ...opts.repo() };
    }
    return client;
  };
  const fetchPull = async (pullNumber: number): Promise<PullRequest> => {
    const { octokit, owner, repo } = connect();
    return (await octokit.rest.pulls.get({ owner, repo, pull_number: pullNumber })).data;
  };
  // One `GET /pulls/{n}` per pull request for the client's life (one run): the PR-number target, the agent PR detection
  // and the accept label all read the same pull request. A failed read is not kept, so a later caller asks again.
  const pulls = new Map<number, Promise<PullRequest>>();
  const getPull = (pullNumber: number): Promise<PullRequest> => {
    let pending = pulls.get(pullNumber);
    if (pending === undefined) {
      pending = fetchPull(pullNumber);
      pulls.set(pullNumber, pending);
      pending.catch(() => pulls.delete(pullNumber));
    }
    return pending;
  };

  return {
    async compareDiff(basehead) {
      const { octokit, owner, repo } = connect();
      const res = await octokit.rest.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead,
        mediaType: { format: "diff" },
      });
      return diffText(res.data);
    },
    async getPullRequest(pullNumber) {
      const data = await getPull(pullNumber);
      return { baseSha: data.base.sha, headSha: data.head.sha };
    },
    async getPullRequestSignoff(pullNumber) {
      const data = await getPull(pullNumber);
      return { author: data.user, labels: data.labels, commits: data.commits };
    },
    async getPullRequestBody(pullNumber) {
      // Takes a copy that is there, and leaves none: the accept label is judged later, and on a pull_request run it has to
      // see the labels of that moment, not the ones from before the contract request.
      return (await (pulls.get(pullNumber) ?? fetchPull(pullNumber))).body;
    },
    async getDescriptionHistory(pullNumber) {
      const { octokit, owner, repo } = connect();
      const data = await octokit.graphql<{ repository?: { pullRequest?: unknown } | null } | null>(
        DESCRIPTION_HISTORY,
        {
          owner,
          repo,
          number: pullNumber,
        },
      );
      return data?.repository?.pullRequest;
    },
    async listPullRequestCommits(pullNumber, page) {
      const { octokit, owner, repo } = connect();
      const res = await octokit.rest.pulls.listCommits({ owner, repo, pull_number: pullNumber, per_page: 100, page });
      return { commits: res.data, hasNext: /\brel="next"/.test(String(res.headers.link ?? "")) };
    },
    async listIssueEvents(issueNumber, page) {
      const { octokit, owner, repo } = connect();
      const res = await octokit.rest.issues.listEvents({
        owner,
        repo,
        issue_number: issueNumber,
        per_page: 100,
        page,
      });
      return { events: res.data, hasNext: /\brel="next"/.test(String(res.headers.link ?? "")) };
    },
    async listCommitPullRequests(sha) {
      const { octokit, owner, repo } = connect();
      const res = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
        owner,
        repo,
        commit_sha: sha,
        per_page: 100,
      });
      return { pulls: res.data, hasNext: /\brel="next"/.test(String(res.headers.link ?? "")) };
    },
    async getPullRequestHead(pullNumber) {
      const { head } = await getPull(pullNumber);
      // A deleted fork leaves no head repository.
      return { owner: head.repo?.owner?.login, repo: head.repo?.name, ref: head.ref, sha: head.sha };
    },
    async listRefActivity({ owner, repo, ref }) {
      const { octokit } = connect();
      const res = await octokit.rest.repos.listActivities({ owner, repo, ref, direction: "desc", per_page: 100 });
      return { activity: res.data };
    },
    async removeLabel(issueNumber, name) {
      const { octokit, owner, repo } = connect();
      await octokit.rest.issues.removeLabel({ owner, repo, issue_number: issueNumber, name });
    },
    async listTree(sha) {
      const { octokit, owner, repo } = connect();
      const { data } = await octokit.rest.git.getTree({ owner, repo, tree_sha: sha, recursive: "1" });
      // Only files count: drop directories ("tree") and submodule entries ("commit"), which `links` names.
      const paths = data.tree.flatMap((entry) => (entry.type === "blob" && entry.path ? [entry.path] : []));
      const links = new Map<string, DiffLinkMode>();
      for (const { path, mode } of data.tree) {
        const kind = linkModeOf(mode);
        if (path && kind !== undefined) links.set(path, kind);
      }
      return { paths, truncated: data.truncated === true, ...(links.size === 0 ? {} : { links }) };
    },
    async viewerLogin() {
      const { octokit } = connect();
      // Works for a personal or user token. An App installation token or the default GITHUB_TOKEN
      // cannot read /user; run() then matches its comment by scope instead of by login.
      try {
        return (await octokit.rest.users.getAuthenticated()).data.login;
      } catch {
        return null;
      }
    },
    async listComments(issueNumber) {
      const { octokit, owner, repo } = connect();
      return octokit.paginate(octokit.rest.issues.listComments, {
        owner,
        repo,
        issue_number: issueNumber,
        per_page: 100,
      });
    },
    async createComment(issueNumber, body) {
      const { octokit, owner, repo } = connect();
      const created = await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
      return created.data.user?.login ?? null;
    },
    async updateComment(commentId, body) {
      const { octokit, owner, repo } = connect();
      await octokit.rest.issues.updateComment({ owner, repo, comment_id: commentId, body });
    },
    async deleteComment(commentId) {
      const { octokit, owner, repo } = connect();
      await octokit.rest.issues.deleteComment({ owner, repo, comment_id: commentId });
    },
  };
}
