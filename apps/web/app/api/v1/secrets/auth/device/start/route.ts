import { endpoint as registryEndpoint } from "@/lib/registry/rules"
import { endpoint as s3Endpoint } from "@/lib/s3api/rules"
import { cliFail, cliLite, serverUrl } from "@/lib/secrets/cli-api"
import { kmsConfigured } from "@/lib/secrets/kms"
import { policy } from "@/lib/secrets/service"
import { getSettings } from "@/lib/signup"
import { grantScopes } from "@/lib/secrets/token-rules"
import { DEVICE_TTL_S, clientIp, limitTokenIp, startDevice, tokenPolicy } from "@/lib/secrets/tokens"

// The CLI asks for a code and the access it wants; the member approves it on /cli (CONTRACT.md).
// Secrets access is only offered while Secrets is on with a root key; files only needs the CLI on;
// buckets and registry only while that feature is on for the server.
export const POST = (req: Request) =>
  cliLite(async () => {
    await limitTokenIp(req, "device-start", 20)
    if (!(await tokenPolicy()).cli) return cliFail(403, "forbidden", "An admin turned the CLI off.")
    const b = (await req.json().catch(() => ({}))) as { deviceName?: unknown; scope?: unknown }
    const settings = await getSettings()
    const scopes = grantScopes(Array.isArray(b.scope) ? b.scope.map(String) : [], {
      secrets: (await policy()).enabled && kmsConfigured(),
      files: true,
      buckets: !!s3Endpoint() && settings.s3Api,
      registry: !!registryEndpoint() && settings.registry,
    })
    if (!scopes.length) return cliFail(403, "forbidden", "Secrets is off on this server, so there is nothing to sign in to.")
    const s = await startDevice(String(b.deviceName ?? ""), clientIp(req), scopes)
    return Response.json({
      userCode: s.userCode,
      verifyUrl: `${serverUrl(req)}/cli?code=${s.userCode}`,
      pollToken: s.pollToken,
      expiresIn: DEVICE_TTL_S,
      interval: 2,
    })
  })
