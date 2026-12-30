# #3: Use Node 24 and npm 11.5.1+ without dummy token for OIDC npm publish

- Ticket: issuedb #3
- Status: in-progress

## EARS SPEC

- [REQ-01] When `publish.yml` runs on an `opencode-v*` tag, the workflow shall run Node 24 with npm `>= 11.5.1` and omit `registry-url` on `actions/setup-node`.
  - Why: Node 22 bundled npm `10.9.9` (which predates npm OIDC trusted publishing) and `registry-url` injected `NODE_AUTH_TOKEN=XXXXX-XXXXX-XXXXX-XXXXX`, causing every CI publish to fail with HTTP 404.
- [REQ-02] When `publish.yml` publishes a matching tag, the workflow shall print the active `npm --version` before `npm publish --provenance --access public` and verify `npm view` serves the published version. [no threshold applies]

## SYNTHESIS

Solution domain: GitHub Actions npm OIDC Trusted Publishing (`id-token: write`, Node 24 + `npm >= 11.5.1`, no `NODE_AUTH_TOKEN`).

## VERIFICATION

- [x] REQ-01: GitHub Actions run `52668453837` on tag `opencode-v0.7.1` (`806af57`) ran `actions/setup-node@v4` with Node 24, passed `ensure npm supports OIDC trusted publishing (>= 11.5.1)`, `bun install --frozen-lockfile`, `bun test`, `tsc --noEmit`, and tag-version check with no dummy `NODE_AUTH_TOKEN`.
- [ ] REQ-02: blocked on one-time operator setup — `npm publish --provenance --access public` in run `52668453837` failed with `ENEEDAUTH` because GitHub Actions Trusted Publisher (`rodmena-limited/opencode-agentbus`, `publish.yml`) is not yet configured on npmjs.com.
