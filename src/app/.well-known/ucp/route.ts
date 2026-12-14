import { profileResponse } from "@/lib/channels/ucp/profile";
import { currentUcpVersion } from "@/lib/channels/ucp/versions";
import { protocolDisabledResponse } from "@/lib/commerce/identity/authenticate";

/**
 * UCP discovery endpoint: the business profile of the current release, with
 * older releases listed in `ucp.supported_versions` (each a leaf profile at
 * `/.well-known/ucp/<version>`).
 *
 * GET /.well-known/ucp
 */
export async function GET(request: Request) {
	if (process.env.UCP_ENABLED !== "true") {
		return protocolDisabledResponse("UCP");
	}
	return profileResponse(request, currentUcpVersion());
}
