# Repo Direction

This fork is experimenting with `t3code` as a frontend shell for stock Every
Code.

## Current Goal

- Keep the GUI strength of `t3code`.
- Target the canonical `code` binary instead of an ECC-specific wrapper.
- Adapt the shell to current Every Code behavior before changing the engine.
- Push engine fixes upstream whenever the integration exposes a real gap.

## Out Of Scope

- Apple-native product work.
- Recreating the archived ECC app surfaces here.
- Carrying a large private engine fork inside this repo.

## Split Of Responsibilities

- This repo owns GUI, desktop/web UX, session presentation, and shell flows.
- `/Users/cbusillo/Developer/code` owns engine behavior, protocols, session
  semantics, and any upstreamable integration hooks.

## Working Rule

When something feels missing, first ask whether the shell can adapt to stock
Every Code as-is. Only change the engine after identifying a concrete blocker.
