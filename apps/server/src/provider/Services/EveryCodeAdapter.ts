import { Context } from "effect";
import type { Effect } from "effect";

import type {
  OrchestrationSessionOwner,
  OrchestrationSessionOwnership,
  ThreadId,
} from "@t3tools/contracts";

import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "./ProviderAdapter.ts";

export interface EveryCodeAdapterShape extends ProviderAdapterShape<ProviderAdapterError> {
  readonly provider: "everyCode";
  readonly setThreadOwnership: (input: {
    readonly threadId: ThreadId;
    readonly conversationId: string;
    readonly owner: OrchestrationSessionOwner;
    readonly cwd?: string;
  }) => Effect.Effect<OrchestrationSessionOwnership, ProviderAdapterError>;
}

export class EveryCodeAdapter extends Context.Service<EveryCodeAdapter, EveryCodeAdapterShape>()(
  "t3/provider/Services/EveryCodeAdapter",
) {}
