import { connection } from "next/server";

import { profileResponse } from "@/lib/channels/ucp/profile";
import { currentUcpVersion } from "@/lib/channels/ucp/versions";
import { protocolDisabledResponse } from "@/lib/commerce/identity/authenticate";
import { isUcpEnabled } from "@/lib/site/features";

/**
 * UCP discovery endpoint: the business profile of the current release, with
 * older releases listed in `ucp.supported_versions` (each a leaf profile at
 * `/.well-known/ucp/<version>`).
 *
 * GET /.well-known/ucp
 *
 * Rendered per request (`connection()`): with cacheComponents a handler that
 * reads no request API is prerendered at build, which would freeze the
 * UCP_ENABLED check and the profile with the build's env and keys.
 */
export async function GET(request: Request) {
	await connection();
	if (!isUcpEnabled()) {
		return protocolDisabledResponse("UCP");
	}
	return profileResponse(request, currentUcpVersion());
}
