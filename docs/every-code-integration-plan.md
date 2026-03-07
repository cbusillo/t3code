# Every Code Integration Plan

This fork is a spike to validate `t3code` as the primary GUI shell for Every
Code.

## Target

- Engine: stock Every Code via the `code` binary.
- Preferred engine changes: upstream pull requests, not long-lived fork-only
  behavior.

## First Milestone

Prove that `t3code` can drive real Every Code sessions without depending on the
archived ECC-native work.

For the hands-on startup checklist, see `docs/first-spike-checklist.md`.

## Initial Adaptation Surface

- `apps/server/src/codexAppServerManager.ts`
  This is the main Codex CLI/app-server bridge and the first place to support
  stock Every Code process startup and resume behavior.
- `apps/server/src/provider/Layers/CodexAdapter.ts`
  This is the provider-facing adapter layer where runtime assumptions are
  normalized for the rest of the app.
- `apps/server/src/providerManager.ts`
  This coordinates provider sessions and will likely need minimal naming or
  capability changes once Every Code is wired in.
- `packages/shared/src/model.ts`
  This encodes provider/model assumptions that currently lean Codex-first.
- `apps/web/src/store.ts`
  This is where provider defaults and model slugs are surfaced in the UI.

## Spike Sequence

1. Confirm how `t3code` currently launches the Codex binary and resumes threads.
2. Swap the local target from `codex` to stock Every Code `code` with the
   smallest possible surface change.
3. Verify session start, session resume, transcript streaming, and approval/tool
   state handling.
4. Record any engine mismatches as concrete issues in
   `/Users/cbusillo/Developer/code`.
5. Upstream or carry only the engine changes that survive that test.

## Success Criteria

- `t3code` can launch and use Every Code without an ECC-specific wrapper.
- The shell preserves real session continuity and activity state.
- The required engine changes are small and upstreamable.
- The resulting UX is stronger than continuing a bespoke native-app effort.

## Failure Criteria

- The integration requires a compatibility layer that rewrites core engine
  semantics.
- Tool or approval state becomes lossy or misleading.
- The shell can render conversations but not operate Every Code reliably.

## Notes

- Do not introduce Apple-native scope into this spike.
- Do not rename the whole app before the integration works.
- Keep the first pass focused on proving the workflow, not polishing branding.
