import { eq } from "drizzle-orm"

import { db } from "@/lib/db"
import { secretCliTokens } from "@/lib/db/schema"
import { getUsage } from "@/lib/quota"
import { listRepos, myNamespace, registryState } from "@/lib/registry/manage"
import { endpoint as registryEndpoint } from "@/lib/registry/rules"
import { listBuckets, s3State } from "@/lib/s3api/manage"
import { endpoint as s3Endpoint } from "@/lib/s3api/rules"
import { cliRoute, serverUrl } from "@/lib/secrets/cli-api"
import { kmsConfigured } from "@/lib/secrets/kms"
import { policy, projectEnvs } from "@/lib/secrets/service"
import { CLI_SCOPES, type CliScope } from "@/lib/secrets/token-rules"
import { projectSlug } from "@/lib/secrets/tokens"
import { getSettings } from "@/lib/signup"
import pkg from "../../../../../package.json"

type Access = { ok: true } | { ok: false; reason: string }

export const GET = (req: Request) =>
  cliRoute(
    req,
    async (p) => {
      const server = serverUrl(req)
      if (p.type === "user") {
        const [settings, pol, s3, reg, [tok], usage, buckets, ns, repos] = await Promise.all([
          getSettings(),
          policy(),
          s3State(p.userId),
          registryState(p.userId),
          db.select({ name: secretCliTokens.name, createdAt: secretCliTokens.createdAt }).from(secretCliTokens).where(eq(secretCliTokens.id, p.tokenId)),
          getUsage(p.userId),
          listBuckets(p.userId).catch(() => []),
          myNamespace(p.userId),
          listRepos(p.userId).catch(() => []),
        ])
        // On the server right now, for anyone.
        const serverHas: Record<CliScope, boolean> = {
          secrets: pol.enabled && kmsConfigured(),
          files: true,
          buckets: !!s3Endpoint() && settings.s3Api,
          registry: !!registryEndpoint() && settings.registry,
        }
        const access = Object.fromEntries(
          CLI_SCOPES.map((s): [CliScope, Access] => {
            if (!serverHas[s]) return [s, { ok: false, reason: "Off on this server." }]
            if (!p.scopes.includes(s)) return [s, { ok: false, reason: "Run `nimbus login` again to allow it." }]
            if ((s === "buckets" && s3 === "disabled") || (s === "registry" && reg === "disabled"))
              return [s, { ok: false, reason: "An admin turned it off for you." }]
            return [s, { ok: true }]
          })
        )
        return Response.json({
          type: "user",
          name: p.name,
          email: p.email,
          server,
          version: pkg.version,
          device: tok?.name ?? null,
          signedInAt: tok?.createdAt.toISOString() ?? null,
          // CLI sign-ins last until signed out or revoked.
          expiresAt: null,
          scopes: p.scopes,
          access,
          usage: {
            used: usage.used,
            quota: usage.quota,
            buckets: buckets.filter((b) => !b.gone).length,
            registry: { namespace: ns?.name ?? null, repos: repos.length, used: usage.registry, quota: usage.registryQuota },
          },
        })
      }
      const envs = await projectEnvs(p.projectId)
      const mine = envs.filter((e) => p.envIds.includes(e.id))
      return Response.json({
        type: "machine",
        name: p.name,
        server,
        scope: {
          project: await projectSlug(p.projectId),
          ...(mine.length === 1 && { env: mine[0].slug }),
          path: `/${p.path}`,
          access: p.access,
        },
      })
    },
    { open: true, any: true }
  )
