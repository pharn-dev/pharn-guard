import { getOctokit } from "@actions/github";
import { describe, expect, it, vi } from "vitest";
import { createGitHubApi } from "../src/api.js";
import { fixture } from "./harness.js";

// CORE-476: the one GraphQL call, the versions of a pull request's description, through the real Octokit with only fetch
// captured. The query is constant; the repository and the number travel as variables.

function apiAnswering(status: number, body: unknown) {
  const fetch = vi.fn(
    async (_url: string, _init?: { method?: string; body?: string }) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
  );
  const api = createGitHubApi({
    token: "t0ken",
    repo: () => ({ owner: 'ac"me', repo: "demo" }),
    getOctokit: (token) => getOctokit(token, { request: { fetch } }),
  });
  return { api, fetch };
}

describe("getDescriptionHistory", () => {
  it("is one POST to /graphql with a constant query and three variables, and returns the pull request as it came", async () => {
    const { history } = JSON.parse(fixture("task-contract/approval/stands.json"));
    const { api, fetch } = apiAnswering(200, { data: { repository: { pullRequest: history } } });
    await expect(api.getDescriptionHistory?.(42)).resolves.toEqual(history);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe("/graphql");
    expect(init?.method).toBe("POST");
    const sent = JSON.parse(init?.body ?? "") as { query: string; variables: unknown };
    expect(sent.variables).toEqual({ owner: 'ac"me', repo: "demo", number: 42 });
    expect(sent.query.replace(/\s+/g, " ")).toBe(
      "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { author { __typename login } body lastEditedAt userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editedAt deletedAt diff } } } } }",
    );
    expect(sent.query).not.toContain("mutation");
  });

  it("gives nothing for a pull request the token cannot see", async () => {
    await expect(apiAnswering(200, { data: { repository: null } }).api.getDescriptionHistory?.(42)).resolves.toBe(
      undefined,
    );
  });

  it("rejects on an errors answer, also one that carries data, and on a refused request", async () => {
    const errors = [{ message: "Resource not accessible by integration" }];
    const data = { repository: { pullRequest: { body: "partial" } } };
    for (const [status, body] of [
      [200, { errors }],
      [200, { errors, data }],
      [403, { message: "Forbidden" }],
    ] as const) {
      await expect(apiAnswering(status, body).api.getDescriptionHistory?.(42)).rejects.toThrow();
    }
  });
});
