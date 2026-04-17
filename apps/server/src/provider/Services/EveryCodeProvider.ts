import { Context } from "effect";

import type { ServerProviderShape } from "./ServerProvider.ts";

export interface EveryCodeProviderShape extends ServerProviderShape {}

export class EveryCodeProvider extends Context.Service<EveryCodeProvider, EveryCodeProviderShape>()(
  "t3/provider/Services/EveryCodeProvider",
) {}
