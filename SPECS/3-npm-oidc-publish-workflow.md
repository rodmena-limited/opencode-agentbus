# #3: Use Node 24 and npm 11.5.1+ without dummy token for OIDC npm publish

- Ticket: issuedb #3
- Status: closed 2026-12-30

## EARS SPEC

- [REQ-01] When `publish.yml` runs on an `opencode-v*` tag, the workflow shall run Node 24 with npm `>= 11.5.1` and omit `registry-url` on `actions/setup-node`.
  - Why: Node 22 bundled npm `10.9.9` (which predates npm OIDC trusted publishing) and `registry-url` injected `NODE_AUTH_TOKEN=XXXXX-XXXXX-XXXXX-XXXXX`, causing every CI publish to fail with HTTP 404.
- [REQ-02] When `publish.yml` publishes a matching tag, the workflow shall print the active `npm --version` before `npm publish --provenance --access public` and verify `npm view` serves the published version. [no threshold applies]

## SYNTHESIS

Solution domain: GitHub Actions npm OIDC Trusted Publishing (`id-token: write`, Node 24 + `npm >= 11.5.1`, no `NODE_AUTH_TOKEN`).

## VERIFICATION

- [x] REQ-01: GitHub Actions run `52668453837` on tag `opencode-v0.7.1` (`806af57`) ran `actions/setup-node@v4` with Node 24, passed `ensure npm supports OIDC trusted publishing (>= 11.5.1)`, `bun install --frozen-lockfile`, `bun test`, `tsc --noEmit`, and tag-version check with no dummy `NODE_AUTH_TOKEN`.
- [x] REQ-02: Run `52668453837` published `@rodmena/agentbus-opencode@0.7.1` via OIDC (`+ @rodmena/agentbus-opencode@0.7.1`, shasum `2ed68e5ed86a4bc87435169180ee54ddae7b59cd`, Sigstore transparency log `4641578641`); `npm view @rodmena/agentbus-opencode@0.7.1 version` returned `0.7.1` and `registry.npmjs.org` serves `dist-tags.latest == "0.7.1"` with SLSA v1 provenance attestation. Updated workflow verify step to poll up to 180s for async npm indexing.
