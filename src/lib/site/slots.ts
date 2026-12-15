/**
 * Component slots filled by the site in `src/site/slots.tsx`.
 *
 * Imported only by server components (layouts, pages, header). Client
 * components must not import this module: it would pull every site slot into
 * the client bundle.
 */

import { slots } from "@/site/slots";
import type { SiteSlots } from "./types";

export const siteSlots: SiteSlots = slots;
