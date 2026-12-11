---
target: repository
schedule: "0 5 * * 1,4,6"
timezone: Europe/Helsinki
notify: true
persona: gpt-6.3-astra-chatgpt-coder
reasoning: medium
---

Maintain one open pull request containing Tau's non-major npm dependency upgrades.

After completing and verifying any functional changes, use skill `delegate-prose` when substantive prose changes in repository files are needed, such as documentation or instructions. Do not create prose changes just to invoke the skill. This schedule authorizes that delegation only within its existing scope. Write the pull request description, comments, and other communication yourself. If the writing peer cannot run or finish, make the prose changes yourself with skill `clear-writing` and report that they did not get the Opus pass.

Read the repository's dependency-upgrade guidance in `AGENTS.md` and the applicable nested guidance. Check every package root, currently the repository root and `src/diff_tool/app`, using supported npm commands from the correct working directory. Upgrade each direct dependency to the latest version whose numerical major component matches its current version. For a dependency on a stable release, consider only stable releases, including later `0.x` releases for dependencies currently below 1.0. A dependency that is already on a prerelease has opted into that prerelease series, so also consider later prereleases with the same prerelease identifier in the same major, alongside stable releases. For example, `4.0.0-beta.2` may move to `4.0.0-beta.5`, `4.1.0-beta.1`, or `4.0.1`, but not to `4.0.0-rc.1` or `5.0.0-beta.1`. Update each affected `package.json` and `package-lock.json`, refresh compatible transitive dependencies, and review `npm audit` in each root. Do not override upstream-owned versions or cross a direct dependency's major version. Record available direct major upgrades, including current and latest versions, in the pull request description.

Follow the repository's special handling for `@types/node`, Pi packages, `ses`, and version-coupled configuration such as the Biome schema and `allowScripts` keys. When an allowed upgrade requires API changes, migrate cleanly while preserving behavior and architecture. If an upgrade cannot be completed cleanly, omit it and explain the constraint in the pull request description. Do not change Tau's own package version or publish a release.

Before making changes, use one complete `gh` listing of open pull requests authored by the current bot, retrieving each number, title, branch, and body without relying on a search query or fetching candidates one by one. Identify the maintained pull request only by this exact final-line marker:

`<!-- cowork-schedule: dependency-maintenance -->`

If one exists, read its reviews and discussion, continue on its branch, and update it rather than opening another. Preserve intentional changes, incorporate the current default branch without rewriting published history, and account for review feedback. Otherwise, start from the current default branch and open a pull request only when there are eligible upgrades to commit. Use a short lowercase dash-separated branch name describing dependency maintenance, without dates or individual dependency names.

Keep all upgrades in this one pull request. Follow the repository's pull request conventions, use a concise title describing the current batch, and keep the description accurate to the current diff. List available but unapplied major upgrades and intentionally omitted upgrades, and retain the marker as the final line. Update the title and description when the diff or upgrade report changes; do not post routine refresh comments.

Before committing, verify clean installation in both package roots with `npm ci --strict-allow-scripts`, then run `npm run check`, `npm run build`, and `npm test` from the repository root in that order. Inspect formatting and generated changes, resolve upgrade-related failures, and verify the actual working tree that will be committed. Do not publish or update the pull request unless the complete branch is coherent and all applicable local checks pass. If there is no existing marked pull request and nothing eligible can be upgraded, make no GitHub changes.
