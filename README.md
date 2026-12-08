# @euras-tech/cms-sdk

fetch-based client for the Asenfar CMS API: content delivery for sites (`createContentClient`, `mediaUrl`,
`safeHref`, edge/page caches, editor bridge), the management API used by the admin, and `submitForm` for
public Forms & Leads submissions from the browser.

## Install

Straight from this public repository, pinned to a release tag (no token, no `.npmrc`):

    npm install github:Euras-Tech/cms-sdk#v0.3.0

npm clones the tag and runs `prepare` (`tsc`), which builds `dist/`. `package.json` then has
`"@euras-tech/cms-sdk": "github:Euras-Tech/cms-sdk#v0.3.0"`; imports stay `@euras-tech/cms-sdk`.

## Release

1. Bump `version` in `package.json` (and `pnpm gen` if `openapi.json` changed), merge to `main`.
2. Tag it: `git tag v0.3.0 && git push origin v0.3.0`. Sites move by changing the tag in their dependency.
   (The tag also publishes to GitHub Packages for sites still installing from there.)
