# Project instructions

`CLAUDE.md` and `AGENTS.md` are identical: change both together. Keep this
file and the READMEs short (this file under 80 lines): cut or merge a rule
before adding one.

- Do not create or commit Markdown files under `docs/` to record plans.
- Present plans and implementation walkthroughs in the chat. Create documentation
  files only when the user explicitly requests them.
- Keep plaintext environment files and private encryption keys out of Git.
  Production credentials belong in the SOPS-encrypted `server/.env.prd.enc` file.
- This is a hobbyist project and will never be used commercially. Do not raise
  commercial-use licensing or terms in answers or plans.

## Repository layout

- `server/`: the Rust backend, crate `sky-karen`. Run `cargo` and `just` from
  `server/`, or `just server <recipe>` from the root. Build output goes to
  `server/target/`.
  - `src/domain/`: provider-neutral aviation types. No I/O, no serde.
  - `src/opensky/`: the OpenSky API client. Its JSON shapes stay private.
  - `src/adsblol/`: the ADSB.lol client, for flight history only. Its JSON
    shapes stay private.
  - `src/telemetry/`: OpenTelemetry tracing, off by default.
  - `src/main.rs`, `config.rs`, `setup.rs`: the binary only, not the library.
  - `motion-kernel/`: a workspace crate, the client's motion model in Rust,
    built to WebAssembly by the client's `npm run wasm` (`?motion=wasm`).
    The server uses only its `EARTH_RADIUS_M`.
  - `tests/`: integration tests; fixtures in `tests/fixtures/`.
- `client/`: the frontend, a Vite + TypeScript app (three.js, d3-geo). Run
  `npm` from `client/` (Node 22.22+): `npm ci`, `npm run dev`, `npm test`,
  `npm run build` (writes `client/dist/`), `npm run test:e2e` (stub OpenSky +
  server + browser, no credits; also `just e2e`). By default it simulates fictional
  flights; `?source=live` polls the server's `/api/v1/live`. Its dependencies, build output and
  tooling stay inside `client/`; see `client/README.md`.
  - `src/`: the app (`src/bench/`: the `?bench=1` benchmark); `tests/`: unit
    tests (`*.test.ts`), Playwright browser checks and the `npm run bench*`
    commands (`e2e/*.mjs`); `public/`: images served as-is.
- `docs/opentelemetry.md`: how tracing works, server and browser.
  `docs/performance.md`: the client's performance work and its measurements.
- Root: `README.md` (overview, formulas; figures in `assets/readme/`),
  `justfile` (runs `server/justfile` recipes; the client has npm scripts
  instead), `flake.nix` and `.envrc` (Nix dev shell), `.githooks/`
  (pre-commit checks), `.github/` (CI, the release bundle and the production deploy).

## Every pull request

- Review the docs against the change: `README.md` and its figures,
  `client/README.md`, and this file. Update anything the change made wrong
  in the same pull request. README formulas must match the code.
- Add spans only in a `Traced<Name>` adapter that wraps a port's real
  adapter, never inline in logic; see `docs/opentelemetry.md`.
- Look for dead code, and for refactors that make the touched code simpler
  or more reliable. Do small ones in the pull request; list larger ones in
  its description.

## Git

- Stage explicit paths, for example `git add server/src/opensky`. Never use
  `git add -A`, `git add .` or `git commit -a`: they stage the whole
  repository, including untracked build output.
- Run `git status --short` before every commit and check every path in it.
- Never commit build output, dependencies or files over 1 MiB. If
  `git status` shows any, fix `.gitignore` instead. Images in
  `client/public/` are exempt from the size limit. `.githooks/pre-commit`
  enforces these rules when `core.hooksPath` is `.githooks` (set by `.envrc`).

## Dev machine

- The dev box has 2 cores and 4 GB of RAM. Run one heavy job at a time: no
  builds while a large git operation runs, and cargo-mutants only with
  `--in-diff` or `-j1`.
