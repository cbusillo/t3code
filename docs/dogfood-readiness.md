# Dogfood Readiness

This note defines the bar for starting internal dogfooding of `t3code` as the
GUI shell for stock Every Code.

## End Goal

- Make this repo the primary desktop and web shell for stock Every Code.
- Keep `/Users/cbusillo/Developer/code` as the canonical engine.
- Prefer shell adaptation first and upstream engine fixes second.

## Dogfood Bar

Start dogfooding when the app is reliable enough for normal daily use without
regular fallback to the terminal.

## Must Have Before Dogfood

- Browser and desktop stability are boring during normal use.
- The suspected scroll-wheel or browser crash is either fixed or ruled out.
- Session lifecycle is reliable: create, send, stream, interrupt, stop,
  reload, reconnect, and resume all work repeatedly.
- UI state is trustworthy across refreshes and reconnects: projects, threads,
  active session, tool activity, approvals, and message history match reality.
- A normal Every Code workflow fits inside the UI: open project, start or
  resume thread, chat, inspect output, use terminals, and recover from common
  failures.
- Failures are diagnosable: bad `cwd`, missing binary, unsupported version,
  disconnected provider, and startup failures all surface clearly.
- The core workflow survives a repeated daily-driver pass, not just a one-off
  clean run.

## Can Wait Until After Dogfood Starts

- UI polish and stronger visual hierarchy.
- Expanded orchestration views beyond what is needed for user trust.
- Nice-to-have project and thread management refinements.
- Deeper diagnostics and observability tooling.
- Broader provider work outside the current Codex or Every Code path.
- Product shaping work that improves delight more than reliability.

## Current Likely Blockers

- The built-in browser or desktop shell may still have a scroll-wheel crash or
  related stability issue.
- The main session loop still needs a deliberate repeated reliability pass.
- State trust needs verification during reload, reconnect, and resume paths.
- Any workflow that still forces fallback to raw `code` should be treated as a
  candidate blocker until proven otherwise.

## Execution Order

1. Reproduce or rule out the browser or scroll crash.
2. Run a focused daily-driver pass across the core workflow.
3. Verify that UI state stays aligned with provider reality during startup,
   streaming, reconnect, and resume.
4. Separate real dogfood blockers from acceptable early rough edges.
5. Start dogfooding once the must-have bar is green.

## Working Rule

Do not wait for polish before starting dogfood. Once the must-have bar is met,
use the app daily and let real usage drive the next set of fixes.
