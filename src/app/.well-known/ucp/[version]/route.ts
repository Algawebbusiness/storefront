import { connection } from "next/server";

import { isLeafVersion, profileResponse } from "@/lib/channels/ucp/profile";
import { protocolDisabledResponse } from "@/lib/commerce/identity/authenticate";
import { isUcpEnabled } from "@/lib/site/features";

/**
 * UCP leaf profile of an older release this store still speaks (listed in the
 * root profile's `ucp.supported_versions`). A leaf describes exactly one
 * version and carries no `supported_versions`. Any other version is 404.
 *
 * GET /.well-known/ucp/<version>
 */
export async function GET(request: Request, { params }: { params: Promise<{ version: string }> }) {
	await connection(); // per request, like the root profile
	if (!isUcpEnabled()) {
		return protocolDisabledResponse("UCP");
	}
	const { version } = await params;
	if (!isLeafVersion(version)) {
		return Response.json({ error: "not_found", message: "No profile for this UCP version" }, { status: 404 });
	}
	return profileResponse(request, version);
}
