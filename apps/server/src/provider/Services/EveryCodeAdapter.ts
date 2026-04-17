import { Context } from "effect";

import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "./ProviderAdapter.ts";

export interface EveryCodeAdapterShape extends ProviderAdapterShape<ProviderAdapterError> {
  readonly provider: "everyCode";
}

export class EveryCodeAdapter extends Context.Service<EveryCodeAdapter, EveryCodeAdapterShape>()(
  "t3/provider/Services/EveryCodeAdapter",
) {}
