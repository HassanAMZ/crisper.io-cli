# crisper.io-cli

**Public** npm CLI (`crisperio`, binary `crisper`; never `npx crisper`). Node >=20, pnpm 10.

- **Worktrees:** develop in a separate git worktree, never directly in the shared `main` checkout (and never bypass worktree edit guards via shell commands).
- **Checks (CI `check.yml`):** `pnpm run typecheck && pnpm test && pnpm run build && pnpm run check:public`.
- **Parity before release:** signed in (`crisper login`), run `pnpm run test:parity` so `src/tool-map.ts` matches every live Crisper MCP tool.
- **Shipping:** publishing a GitHub release (`v<version>` matching `package.json` on `main`) runs `check.yml` + full-history `gitleaks` scan and publishes to npm via trusted publishing (`publish.yml`). Never poll CI with `sleep` loops.
- **What can't be undone:** public git history and npm tarballs — never commit secrets, internal URLs, local paths, or customer data; keep `AGENTS.md` excluded from `package.json` `"files"` (`["dist", "README.md"]`).
