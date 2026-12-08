# @euras-tech/cms-sdk

fetch-based client for the Asenfar CMS API: content delivery for sites (`createContentClient`, `mediaUrl`,
`safeHref`, edge/page caches, editor bridge), the management API used by the admin, and `submitForm` for
public Forms & Leads submissions from the browser.

    npm install @euras-tech/cms-sdk

Published on the public npm registry: no `.npmrc` or token needed to install.

## Release

1. Bump `version` in `package.json` (and regenerate types with `pnpm gen` if `openapi.json` changed).
2. Merge to `main`, then tag: `git tag v0.3.0 && git push origin v0.3.0`.
3. `.github/workflows/publish.yml` checks the tag matches the version, runs `gen:check`, tests and build, and
   publishes with the `NPM_TOKEN` secret.
