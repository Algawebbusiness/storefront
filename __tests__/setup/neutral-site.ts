/**
 * Core tests always run against the NEUTRAL site layer (the template's
 * defaults), never against a fork's own `src/site/*`: a shop changing its
 * brand, slots or features must not turn the core suite red after a template
 * merge. Tests of the site layer itself live in `src/site/**` and run in the
 * "site" vitest project without this setup (vitest.config.ts).
 */

import { vi } from "vitest";

vi.mock("@/site/config", () => ({ default: {} }));
vi.mock("@/site/slots", () => ({ slots: {} }));
