# First Spike Checklist

Use this checklist when starting a fresh session in this repo.

## Read First

1. `AGENTS.md`
2. `docs/repo-direction.md`
3. `docs/every-code-integration-plan.md`
4. This file

## Goal Of The First Spike

Prove that this fork can launch and use stock Every Code via the `code` binary
without changing the engine first.

The first pass is intentionally narrow:

- no Apple-native scope
- no branding rewrite
- no engine changes in `/Users/cbusillo/Developer/code` unless the spike finds a
  concrete blocker

## Local Setup

Install dependencies:

```bash
bun install
```

Useful local commands:

```bash
bun run dev
bun run dev:server
bun run dev:web
bun run lint
bun typecheck
```

Current dev defaults from `scripts/dev-runner.ts`:

- server port: `3773`
- web port: `5733`

## First Files To Inspect

- `apps/server/src/codexAppServerManager.ts`
- `apps/server/src/provider/Layers/CodexAdapter.ts`
- `apps/server/src/providerManager.ts`
- `packages/shared/src/model.ts`
- `apps/web/src/store.ts`

## Current Codex-Specific Launch Point

The main current process launch assumption is in
`apps/server/src/codexAppServerManager.ts`.

Important current behavior:

- `provider` is hardcoded as `"codex"` in multiple places
- the provider wiring is still Codex-named, but the default app-server
  binary target is `code`
- the process is spawned as `<resolved binary> app-server`, which currently
  means `code app-server` by default
- `CODEX_HOME` is optionally injected from provider options
- default models are Codex-first (`gpt-5.3-codex`, `gpt-5.3-codex-spark`)

Use this to locate the first edit surface quickly:

```bash
rg -n "app-server|codexBinaryPath|CODEX_HOME|gpt-5.3-codex|provider:\
  \"codex\"" \
  apps/server/src/codexAppServerManager.ts
```

## First Engineering Sequence

1. Confirm the repo still launches stock Every Code through the `code` binary.
2. Verify the current launch, resume, and UI hydration paths still work after
   each integration change.
3. Keep naming churn minimal on the first pass; proving the workflow matters
   more than renaming every provider label.
4. Attempt a real session start and resume flow.
5. Record every mismatch before touching the Every Code engine repo.

## What Success Looks Like

- the server launches `code` successfully
- a session starts without an ECC-specific wrapper
- transcript streaming appears in the UI
- tool or approval activity remains legible
- session resume either works or fails in a clearly diagnosable way

## Likely Breakpoints

- `code` may not expose the exact same app-server startup contract expected by
  `codexAppServerManager.ts`
- model slug normalization may reject or rewrite current Every Code defaults
- provider naming may assume `codex` too deeply in UI or persistence layers
- home/config path assumptions may rely on `CODEX_HOME` semantics
- resume/thread identifiers may not match current Every Code behavior exactly

## Logging Discipline

When you hit a mismatch, write down:

- the command that was launched
- the stderr/stdout symptom
- whether the issue is shell-side or engine-side
- the smallest upstreamable engine fix that would remove the blocker

## Handoff Rule

Do not jump into `/Users/cbusillo/Developer/code` immediately.

First finish the shell-side spike far enough to answer:

- can this be adapted here?
- or is there a real stock-Every-Code gap that should be fixed upstream?
