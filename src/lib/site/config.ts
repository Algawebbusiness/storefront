/**
 * The resolved site config: `src/site/config.ts` merged over the neutral
 * defaults. Core code reads shop settings from here (or from the shims that
 * re-export parts of it, e.g. `@/config/brand`), never from `@/site/*` directly.
 */

import siteInput from "@/site/config";
import { resolveSiteConfig } from "./define";

export const siteConfig = resolveSiteConfig(siteInput);
