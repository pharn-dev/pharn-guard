# Dependency safety

An agent that adds a dependency can add one that does not exist yet (an invented name anyone can then publish), one
published last week, or one fetched from a git repository or an arbitrary URL. Dependency safety (A13) checks only the
dependencies a pull request **adds or changes**, never the whole tree, in npm manifests and lockfiles (`package.json`,
`package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock` classic and berry) and Python ones
(`requirements*.txt` and `requirements/*.txt` and the files they include, `pyproject.toml` with `[build-system] requires`, PEP 621, dependency
groups, poetry dependencies and sources, and uv's `[tool.uv.sources]` and indexes, `poetry.lock`, `uv.lock`). It reads the touched files at the merge base and at HEAD from committed
git objects, in the CLI and the Action, with or without an org policy.

| Signal | What it finds | Needs | Default |
| ------ | ------------- | ----- | ------- |
| D01 | An added package the registry does not know (404): a slopsquatting target | lookups | `block` |
| D02 | An added package first published fewer than `min_age_days` (30) days before the head commit | lookups | `warn` |
| D03 | An added unscoped npm package downloaded fewer than `min_weekly_downloads` (100) times last week (npm only: PyPI has no first-party download count) | lookups | `warn` |
| D04 | Lockfile drift: a manifest's dependencies (a `package.json` override field included) changed while the lockfile that governs it (beside it, or a workspace root lockfile that lists it as an importer) did not change or does not record the new spec; or a lockfile gives a version a different hash than the merge base did, only one of a weaker algorithm, or none, wherever the package is installed (in `pnpm-lock.yaml` also one archive of a tool pnpm downloads itself); or a `pnpm-lock.yaml` installs another package for a range or tag of a dependency's own name, or a lockfile entry's public registry URL names another package or cannot be read for one | nothing | `block` |
| D05 | An added or changed dependency or lockfile entry from a git repository, a URL off the ecosystem's public registry hosts (for npm `registry.npmjs.org` and `registry.yarnpkg.com`, for Python `pypi.org` and `files.pythonhosted.org`; https only, no credentials or port) or off the private registry hosts you allow (see Private registries below), or a local file; or a requirements file or `pyproject.toml` that adds a package index off them; or a requirements file that includes a list from a URL off them, or from outside the repository, or holds an environment variable pip or uv fills in; or a `pyproject.toml` requirement with a field its build backend fills in; or a committed path named like a URL (see below). In `pyproject.toml` this covers `[build-system] requires`, `[project]` dependencies, `[project.optional-dependencies]`, `[dependency-groups]`, poetry's `[tool.poetry.dependencies]`, `[tool.poetry.dev-dependencies]` and `[tool.poetry.group.<name>.dependencies]`, `[tool.poetry.requires-plugins]`, `[tool.poetry.build-constraints]`, uv's `[tool.uv.sources]` and the `dev-dependencies`, `override-dependencies`, `constraint-dependencies`, `build-constraint-dependencies` and `extra-build-dependencies` of `[tool.uv]`, `extra-build-dependencies` of `[tool.uv.pip]` (a dependency written as its own sub-table, an inline table or dotted keys alike; every item of an array of sources), and as indexes the `url` of each `[[tool.poetry.source]]` and `[[tool.uv.index]]` and uv's `index-url`, `extra-index-url` and `find-links` in `[tool.uv]` and `[tool.uv.pip]`, whose finding names the table. In `package.json` this covers the three override fields, npm's `overrides` (every nested leaf), yarn's `resolutions` and `pnpm.overrides`, and the dependencies `pnpm.packageExtensions` gives other packages, whose finding names the field; any spec holding a `:` or a `/` other than `workspace:`, `catalog:` and, for `node`, `deno` and `bun`, `runtime:`, with an `npm:` alias and a yarn `patch:` judged by the spec inside them (`ssh://…`, `user@host:x.git`, `https:host/x`); and `jsr:`, which installs from `npm.jsr.io` and passes only when that host is allowed. In `uv.lock` it also covers a package's `sdist` and `wheels` URLs, which uv downloads from: each must be on the package's registry host, a file host of that registry (PyPI: `files.pythonhosted.org`) or an allowed host, so a package that keeps a PyPI source and points a wheel elsewhere is D05. In `pnpm-lock.yaml` it also covers the archives of a tool pnpm downloads itself, such as Node.js (`node`, `deno` and `bun` pass with the URLs pnpm writes), a package of a registry built into pnpm (`npm.pkg.github.com` for `gh:`, `npm.jsr.io` for `@jsr`) unless its host is allowed, and a link to a local directory that is neither a project of the lockfile nor the directory the manifest or an override asks for, a `workspace:` path (`workspace:./ui`) included | nothing | `block` |

**Private registries.** A team that runs its own npm or PyPI registry (Artifactory, Nexus, a private index) names its
host once, and D05 stops flagging URLs on it. Give the host in the `dependency-allowed-hosts` input (comma or newline
separated), the CLI's repeatable `--dependency-allowed-host` flag, or an app policy's `dependencies.allowed_hosts`. Each
entry is an exact host name, matched case-insensitively: the letters A-Z and a-z, digits, `.` and `-`, 1 to 253
characters, with no scheme, path, port, user name or wildcard (`npm.corp.example`, not `https://npm.corp.example/` or
`*.corp.example`), and at most 50 entries; an entry that is not a host name fails the step (exit `2` in the CLI). The
public hosts of the package's own ecosystem stay allowed, a host you name is allowed for both, and allowing a host does
not relax the URL rule: a URL on it still has to be `https` with no user name, password or port, and a sibling such as `evil.npm.corp.example` is not the host. yarn berry records
no host for most registries, but it does for one whose tarballs are not at `/<name>/-/<name>-<version>.tgz`, such as
GitHub Packages (`npm.pkg.github.com`) and some Artifactory setups: a package added or updated from there is D05 until
that host is allowed. Anyone can publish on a shared host, and allowing it trusts every package on it. A package resolved
from an allowed host is not looked up in a public registry (the lookups skip it, as they skip every off-registry
source), whether the pull request added that lockfile entry or it was already there (a transitive package the pull
request now declares directly), unless the same lockfile also installs the name from an explicit public registry URL
(see Lookups below), and the Action never calls the allowed host. `.pharn/ci.yml` cannot set the list (the change under
review can edit that file): a `dependencies.allowed_hosts` key there is refused with an error that names the input. An
app policy's list **replaces** the input's, so an input host the policy does not name is ignored and named, by setting
and layer only, in `POLICY_OVERRIDE_IGNORED`; a `file:` policy may not allow a host (its list is recorded and not
applied). An app policy whose `dependencies` key holds only `allowed_hosts` still requires the check, like any
`dependencies` key. A workflow edit in the pull request changes the input like every other input; the app policy is the
control that a pull request cannot move (docs/THREAT-MODEL.md, row D8 and residual 43).

A mirror that pnpm downloads Node.js from (`node-mirror:release` in `.npmrc`, or the `nodeDownloadMirrors` setting) is
recorded in `pnpm-lock.yaml` and is D05 until its host is allowed in the same way.

**Lookups are opt-in.** A lookup sends a package name to a third party, and an unscoped private package name would leak,
so the default `dependencies: auto` makes no network call. With `dependencies: lookup` (or `dependencies.lookup: true`
in `.pharn/ci.yml`, or an org policy's `dependencies.lookup: true`) the Action looks up each package the pull request
added, with a new dependency or by pointing an existing one at another package (see "A changed dependency" below): one
`GET https://registry.npmjs.org/<name>` (the full document: the abbreviated one has no publish times) and one `GET
https://api.npmjs.org/downloads/point/last-week/<name>` per npm package, one `GET https://pypi.org/pypi/<name>/json` per
PyPI package. Only the name is sent: no token, no repository name, no query, `User-Agent: pharn-guard`, no redirect, 5 s
per request, at most 50 packages and 60 s per run. Scoped npm names (`@org/x`), `workspace:` packages, git and path
specs, and URL specs off the public registry (see the spellings below) are never looked up, and neither is a name that a
lockfile read at HEAD (a touched one, or the workspace root lockfile of a touched `package.json` whose dependencies
changed, peer dependencies included) resolves anywhere but the public registries: a git repository, a local path, a URL
off the four public hosts (an allowed private host included) or, in `uv.lock`, a file URL off its registry's hosts and
the allowed hosts. That holds for an entry the pull request did not touch.

A name with both a private and a public copy is looked up only when an entry of the **same lockfile**, under any name,
has an explicit public registry URL that names it: `https://registry.npmjs.org/<name>/…` or
`https://registry.yarnpkg.com/<name>/…`, or, in `uv.lock` and `poetry.lock`, the source `https://pypi.org/simple`. The
install already asks that registry for the name, and D01 to D03 then judge the public copy. An entry that names no host
(pnpm, yarn berry's `npm:`, a `package-lock.json` entry with no `resolved`, a `poetry.lock` package with no source)
proves nothing, so the name stays out. For an alias (`"foo": "npm:bar@^1"`) the name is the target, `bar`, which is also
how a yarn classic lockfile and a version 1 `package-lock.json` are read.

**The name that is looked up** is the one the install asks the public registry for, which is not always the dependency
key. The key of an alias or a URL is a local name, may be private, and is not sent. It is sent only where the spec may be
a range, version or tag of the dependency itself.

- **A direct URL on the public registry** is looked up by the package the URL names: `"x":
  "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz"` (or `registry.yarnpkg.com`) is `evil`. For PyPI the host is
  `files.pythonhosted.org` (or `pypi.org`, which redirects there) and the name is the project of the wheel's or sdist's
  file name, in a requirements file, `pyproject.toml` or `[tool.uv.sources]`. The install fetches that URL, so the name
  is looked up even when a lockfile also resolves it from a private host. A URL on an allowed private host is not looked
  up.
- **`npm:` with a name and a version** (`npm:bar@^1`) is an alias, and `bar` is looked up; of nested aliases
  (`npm:foo@npm:bar@^1`) the last. Yarn classic reads a nested alias differently, so it is also D05 where the lockfile is
  yarn classic's or there is none to tell.
- **yarn's `patch:`** installs the package it patches: that package is looked up when it is not the dependency itself. A
  patch of the dependency's own package is looked up only like the package without it: when it is added, and not from
  `resolutions`. A `workspace:` package inside a patch or an alias is never looked up.
- **`npm:` with no version** means different things to different package managers, so the lockfile that governs the
  manifest decides:

  | Spec of `foo` | yarn berry | npm, yarn classic | pnpm | no lockfile |
  | --- | --- | --- | --- | --- |
  | `npm:^1.0.0`, `npm:*` (no package can be called that) | `foo` | `foo` | `foo` | `foo` |
  | `npm:1.0.0`, `npm:1.x` (a version, but also a possible package name) | `foo` | `1.0.0` | both | both |
  | `npm:latest`, `npm:bar` (a word) | `foo`: the word is a dist-tag | `latest`, `bar` | `latest`, `bar` | `latest`, `bar` |

  In yarn berry `npm:latest` is the `latest` tag of `foo` itself, like a plain `latest`. Two lockfiles in one directory
  that read the spec differently give both names. pnpm 10 reads a package called `1.0.0`, and later versions read a
  version of `foo`; the pull request writes the lockfile, so nothing in it settles which. A yarn berry lockfile that was
  not one at the merge base (the pull request adds it, or turns a yarn classic one into berry) is read as "no lockfile" as
  well. Where `1.0.0` is only one of two readings under pnpm or with no lockfile, a 404 for it is no D01.

**A changed dependency** is looked up when its new spec installs a package from the public registry that its old spec did
not. Both specs are read the same way, by the table above, under each lockfile that governs the manifest. The two are the
entries of one section and name at the merge base and at HEAD: a dependency that moves to another section or manifest, or
is spelled another way, counts as added.

| Change of `foo` | Looked up |
| --- | --- |
| `^1.0.0` to `^2.0.0`, to a tag, to a `catalog:` entry of `foo` or to `npm:foo@^2.0.0`, and `npm:bar@^1` to `npm:bar@^2`: read as the same package | nothing |
| `^1.0.0` or `npm:bar@^1` to `npm:evil@^1`, or to a yarn `patch:` of `evil` | `evil` |
| Any spec to a direct public registry URL of `evil`, unless it was a URL of `evil` before | `evil` |
| A range or alias to a direct public registry URL of `foo` itself: the range may have installed a private `foo` | `foo` |
| `npm:1.0.0` to `npm:2.0.0` | yarn berry: nothing (a version of `foo`). Others: `2.0.0`, which can be a package of that name |
| An alias (`npm:bar@^1`), a `workspace:`, git or path spec or a URL off the public registry, to a range of `foo` (or `npm:foo@^1`) | `foo`, only when a lockfile that governs the manifest has an explicit public registry URL that names it |
| pnpm's `workspace:bar@*`, or an alias or a yarn `patch:` of `bar` from a `workspace:`, git or path spec or a URL off the public registry, to `npm:bar@^1` | `bar`, under the same condition |

In the last two rows the old spec shows that the name is a local one or may be a private package, so it is sent only
when the install certainly asks the public registry for it. npm and yarn classic record that URL; pnpm, yarn berry and a
requirements file do not, so there it is not looked up. A local directory in a `pyproject.toml` or a requirements file
is not read as a dependency, so a change from one to a version counts as added and the name is looked up. The table
holds for the value of an override too, except that one that goes back to a range gives no lookup: the tree already
names that package. Everything that keeps the name of an added dependency in the job keeps that of a changed one too.

**What pnpm installs where the manifest does not say it** is read from the `pnpm-lock.yaml`. For a `catalog:` dependency
the spec is in `pnpm-workspace.yaml`, so the version its project has in the lockfile is read too: `bar@1.0.0` for `foo`
is an alias of `bar`, and `bar` is looked up by the tables above. An added `foo` is looked up as well, whatever the
lockfile shows: the pull request writes the lockfile, and the check does not read the settings that say which one pnpm
uses. A version in no form pnpm writes makes the lockfile unread, which fails the check. The lockfile also lists the
overrides pnpm applied, from the `package.json` and from `pnpm-workspace.yaml`. A changed catalog entry or override is
therefore looked up when the `package.json` did not change; the finding is then in the lockfile, once for each package.
The dependencies that `pnpm.packageExtensions` in a `package.json` gives other packages are read like its dependency
sections, except that a change of them is no D04, and that they are not looked up while no lockfile beside the
`package.json` changed. So are those of the `packageExtensions` in a `pnpm-workspace.yaml`.

**yarn's catalogs.** The entries of `catalog` and `catalogs` in a `.yarnrc.yml` the pull request touches are read like the
dependencies of a `package.json` (D01 to D03 and D05), since `yarn.lock` changes with them and no manifest does.

**A git dependency you mean to keep.** D05 reports each new commit of it, and no setting accepts one. Review the commit in
its own repository, then have a maintainer merge the pull request over the check.

An unscoped package of the repository's own workspace that a member declares with a version range (`"ui": "^1.0.0"`) is
not looked up when the check can prove the install links it. The pull request writes the lockfile, so a link is not
enough. All of these must hold: every lockfile in the manifest's directory and above it was read at the merge base and
at HEAD, is spelled as its package manager writes it, and holds no other copy of the name; one links the name to a
directory (npm, pnpm, yarn berry, uv); that lockfile already listed both the member and the directory at the merge base;
the directory's tracked `package.json` or `pyproject.toml` has that name at the merge base and at HEAD; and, for npm
packages, its version is a full `a.b.c` in the declared range (the exact version, `*`, or `^`, `~` or `>=` with a plain
`a.b.c`). Otherwise the name is looked up. A workspace package or a member the pull request itself adds is therefore
looked up: a planted directory must not hide a package from D01. For npm packages, the `workspace:` protocol or a scope
keeps such a name in the job.

A Python package can also move to PyPI while its dependency keeps its name, or only its version changes: a
`[tool.uv.sources]` entry is dropped or names another index. Such a package is looked up when the changed lockfile beside
the `pyproject.toml` gives it the source `https://pypi.org/simple` and took it from a private index, git, a path or the
workspace at the merge base.

An untouched lockfile beside the manifest is not read, so while D04 blocks the manifest because that
lockfile did not change, none of the names the manifest adds is looked up; the lookups run once the lockfile is updated.
An added `package.json` override names a package already in the tree, so it is looked up only when its value brings in
another one: the target of an `npm:` alias or the package of a direct public registry URL. A D01, D02 or D03 finding
names the package that was looked up, at the line that asks for it. A lookup that fails is fail-open:
`DEPENDENCY_LOOKUP_UNAVAILABLE` (warn) counts what was not checked and `dependencies.lookups` says `unavailable`. D02
compares with the head commit's time from git, never the clock. The CLI never makes a network call, so it runs D04 and
D05 only and reports `lookups: off`.

**A declared URL on a public registry must be spelled plainly**, or it is D05: `https`, the host, a path of letters,
digits and `. _ ~ ! * ' ( ) @ + -` (`%21`, `%2B`, `%40` and `%2F` are read too) with no empty, `.` or `..` segment, and an
optional query or fragment, in all at most 8192 characters. An environment marker after a Python URL is not part of it
(put a space before its `;`: without one the marker may hold no `/`, `\` or `%`). Package managers, URL clients and
the registries read other spellings differently (`//../`, a backslash, a `%00`, `https://pypi.org;@host/`), so the check
cannot say which host or package such a URL means. No registry writes one. This is judged in every mode but `never`, for
the specs in a `package.json`, a requirements file and a `pyproject.toml`; a lockfile's URLs are judged by their host.

**A requirements file is read as pip and as uv read it**, since nothing in it says which one installs it and they end and
join lines differently: what either would install is judged, once. A local archive with no directory before it
(`x-1.0.tar.gz`) is a local file, as pip takes it. A list of requirements included from a URL (`-r https://…`, `-c
https://…`) is D05 unless its host is allowed. A file that declares an encoding in which pip would read another text than
UTF-8 is unread, which fails the check (`DEPENDENCY_CHECK_INCOMPLETE`): save it as UTF-8 and drop the declaration; that
change passes.

**What a requirements file includes is judged too.** `-r deps.in` and `-c limits.cfg` are read from the commits, whatever
the files are called, also when the pull request changes only them and when one includes another. A finding names the
included file and its line. The names in a constraints file (`-c`) are not looked up, as it installs nothing by itself. An
include that leads outside the repository is D05, and an included file the check cannot read fails it
(`DEPENDENCY_CHECK_INCOMPLETE`), whether or not the pull request touched it. So does one with a line that pip does not take
for a requirement (`KEY=value`), and none of its names is looked up. The bounds are in [What dependency safety does not
read](../LIMITS.md#what-dependency-safety-does-not-read).

**An environment variable in a requirements file is D05** where it can decide what is installed. pip and uv fill in
`${NAME}`, and in CI a pull request author picks some values, such as the branch name, so the file does not say what runs.
This covers the name, extras, version, URL, path or marker of a requirement, the value of `-e`, `-r` or `-c`, the path of an index URL and any
other word of an option line. A variable in a comment or a `--hash` is no finding, and an index URL with variables as its
credentials is judged by the URL rule as written (it has a user name). Write the value into the file, or keep the index and
its credentials out of it (`PIP_INDEX_URL`, `UV_DEFAULT_INDEX` or a keyring in the workflow). The same holds for a field
that a build backend fills in (`{env:NAME}` for hatchling, `${NAME}` for pdm-backend) in `[project]` dependencies, optional
dependencies, dependency groups and build requirements.

**A committed path named like a URL is D05.** pip and uv look for the URL of an index in the working directory before they
ask it, so a directory called `https:` in the repository can take the place of PyPI.

**Who decides.** The `dependencies` input is the base. `.pharn/ci.yml` is carried by the pull request, so it may only
tighten: `lookup: true` turns lookups on over `auto` but never over the workflow's `never` (a file the pull request
carries must not make the job send names to a registry the workflow owner refused), and `min_age_days` and
`min_weekly_downloads` only raise the defaults. An app policy with a `dependencies` key requires the check (`never`
becomes `auto`, recorded in `POLICY_OVERRIDE_IGNORED`), its `lookup: true` turns lookups on, its minimums replace the
defaults (lower layers can still raise them) and its `registries` narrow the ecosystems looked up. A `file:` policy is
treated like `.pharn/ci.yml`: its `registries` and its `allowed_hosts` are not allowed.

**How a block fails the check.** Each signal id adds one `DEPENDENCY_D01` to `DEPENDENCY_D05` message whose level follows
its findings' severity, the way the agent config secret check and the prompt-injection scan do: `block` is an `error`
and the verdict is `fail`, `warn` a warning. The test-integrity mode and the accept label do not lower it. The report's
optional `dependencies` object (present only when the change touched a manifest, a lockfile or a file a requirements file
includes, or added a path named like a URL, or a `.yarnrc.yml` makes yarn read another lockfile) holds `checked` (how many
dependencies and lockfile entries were added or changed), `lookups` (`off`, `done` or `unavailable`) and `signals`
(id, severity, ecosystem, path, line, detail, and the package name and version spec only when they pass a strict
allow-list; at most 200, `truncated` counts the rest). A detail is at most 300 characters: a D04 detail that names a
lockfile under a deep directory drops the start of the lockfile path, which repeats the finding's `path`, and keeps
`…/`, its last whole directories and its file name, so it still shows which directory holds the lockfile; the fixed
words stay whole and the finding's `path` stays complete. A manifest or lockfile that could not be read is listed in
`dependencies.unread` with one `DEPENDENCY_CHECK_INCOMPLETE` message. So is a `.yarnrc.yml` that gives yarn's lockfile
another name than `yarn.lock`, when the change concerns that lockfile, and one whose setting cannot be read for certain
or that is past its own caps (1 MiB a file, 1,000 files and 8 MiB in all). It is an `error`, and the verdict is `fail`, when
the pull request can be the cause: a file that is not valid, over 32 MiB (the cap for one file, the same as the cap for
one side), past 100 files or 32 MiB a side (the files requirements files include have caps of their own), binary, or missing at its revision. The message names each file, its reason
and the cap it went past. It stays a warning only when git could not read that side at all (a diff not from local git,
a shallow clone): the runner's doing, not the pull request's. So a lockfile the check could not read never passes where
the same lockfile read would block. With `dependencies: never` nothing is read and there is no message. The comment shows a **📦 Dependencies** section when something was added or changed. Messages name counts and
`path:line` only. A Dependabot bump that changes the manifest and the lockfile together, and a lockfile-only refresh
of transitive versions, give no finding. What D04 and D05 do not read is in [What dependency safety does not read](../LIMITS.md#what-dependency-safety-does-not-read).
