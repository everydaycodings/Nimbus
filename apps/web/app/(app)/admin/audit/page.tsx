import { and, desc, eq, lt, type SQL } from "drizzle-orm"
import Link from "next/link"

import { AdminPage, FRAME } from "@/components/admin/setting"
import { db } from "@/lib/db"
import { auditEvents } from "@/lib/db/schema"
import { formatBytes } from "@/lib/file-rules"

export const metadata = { title: "Audit log · Admin · Nimbus" }

const PAGE = 100
const when = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
})

const bytes = (d: string | null, unit = "") =>
  d === "default" || !d ? "the default" : `${formatBytes(Number(d))}${unit}`

// What happened, in words. `who` is the member it was done to.
function sentence(e: typeof auditEvents.$inferSelect, who: string) {
  const d = e.detail
  switch (e.action) {
    case "status":
      return d === "active"
        ? `approved ${who}`
        : d === "rejected"
          ? `rejected ${who}`
          : `moved ${who} back to pending`
    case "role":
      return d === "admin" ? `made ${who} an admin` : `made ${who} a member`
    case "quota":
      return `set ${who}'s storage limit to ${bytes(d)}`
    case "upload_speed":
      return `set ${who}'s upload speed to ${bytes(d, "/s")}`
    case "reset_2fa":
      return `reset two-factor for ${who}`
    case "temp_password":
      return `gave ${who} a temporary password`
    case "delete_vault":
      return `deleted ${who}'s vault “${d}”`
    case "webdav":
      return `turned WebDAV ${d} for ${who}`
    case "revoke_app_password":
      return `revoked ${who}'s app password “${d}”`
    case "s3":
      return `turned S3 ${d} for ${who}`
    case "s3_key_create":
      return `made the S3 access key ${d}`
    case "s3_key_update":
      return `changed the S3 access key ${d}`
    case "s3_key_rotate":
      return `rotated the secret of the S3 access key ${d}`
    case "s3_key_disable":
      return e.targetName ? `disabled ${who}'s S3 access key ${d}` : `disabled the S3 access key ${d}`
    case "s3_key_enable":
      return e.targetName ? `enabled ${who}'s S3 access key ${d}` : `enabled the S3 access key ${d}`
    case "s3_key_revoke":
      return e.targetName ? `revoked ${who}'s S3 access key ${d}` : `revoked the S3 access key ${d}`
    case "s3_bucket_add":
      return `made the folder “${d}” an S3 bucket`
    case "s3_bucket_rename":
      return `renamed the S3 bucket ${d}`
    case "s3_bucket_quota":
      return `changed the size limit of the S3 bucket ${d}`
    case "s3_bucket_cors":
      return `changed the CORS rules of the S3 bucket ${d}`
    case "s3_bucket_lifecycle":
      return `changed the lifecycle rules of the S3 bucket ${d}`
    case "s3_bucket_public":
      return `changed public read of the S3 bucket ${d}`
    case "s3_bucket_remove":
      return `stopped using “${d}” as an S3 bucket`
    case "registry_name_claim":
      return `claimed the registry name ${d}`
    case "registry_org_create":
      return `made the registry org ${d}`
    case "registry_org_delete":
      return `deleted the registry org ${d}`
    case "registry_token_create":
      return `made the registry token ${d}`
    case "registry_token_revoke":
      return e.targetName ? `revoked ${who}'s registry token ${d}` : `revoked the registry token ${d}`
    case "registry_repo_create":
      return `made the repository ${d}`
    case "registry_repo_delete":
      return `deleted the repository ${d}`
    case "registry_tag_delete":
      return `deleted the tag ${d}`
    case "registry_repo_restore":
      return `restored the repository ${d} from Trash`
    case "registry_tag_restore":
      return `restored ${d} from Trash`
    case "registry_trash_purge":
      return `deleted ${d} from Trash for good`
    case "registry_policy":
      return `set registry cleanup rules for ${d}`
    case "registry_hook":
      return `changed a registry webhook: ${d}`
    case "registry_mirror":
      return `changed a registry mirror: ${d}`
    case "registry_gc":
      return `ran registry garbage collection (${d})`
    case "registry_quota":
      return `set the registry storage limit for ${d}`
    case "registry":
      return `turned the registry ${d} for ${who}`
    case "invite_create":
      return "made an invite link"
    case "invite_revoke":
      return "revoked an invite link"
    case "link_revoke":
      return `revoked a public link of ${who}`
    case "transfer_revoke":
      return `revoked a transfer from ${who}`
    case "backup_download":
      return "downloaded a database backup"
    case "settings":
      return "changed settings"
    case "virus_found":
      return `found a virus in ${d}`
    case "quarantine_release":
      return `marked ${d} as not a virus`
    case "quarantine_delete":
      return `deleted the infected file ${d} for good`
    case "library_add":
      return `added the library ${d}`
    case "library_delete":
      return `removed the library ${d} from Nimbus (the files on disk are untouched)`
    case "library_offline_remove":
      return `removed offline library files (${d})`
    case "quarantine_purge":
      return `deleted the infected file ${d}`
    case "secrets_unlock":
      return `unlocked Secrets (${d})`
    case "secrets_unlock_failed":
      return `failed to unlock Secrets (${d})`
    case "secrets_reveal":
      return `revealed secrets: ${d}`
    case "secrets_copy":
      return `copied secrets: ${d}`
    case "secrets_read":
      return `read secrets, ${d}`
    case "secrets_write":
      return `Secrets: ${d}`
    case "secrets_import":
      return `imported secrets, ${d}`
    case "secrets_export":
      return `exported secrets, ${d}`
    case "secrets_project_create":
      return `created the Secrets project “${d}”`
    case "secrets_project_delete":
      return `deleted the Secrets project “${d}”`
    case "secrets_env_add":
      return `added the environment “${d}” to a Secrets project`
    case "secrets_env_delete":
      return "deleted an environment from a Secrets project"
    case "secrets_folder_delete":
      return `deleted the Secrets folder ${d}`
    case "secrets_pin_set":
      return "set a Secrets PIN"
    case "secrets_pin_removed":
      return "removed their Secrets PIN"
    case "secrets_member_add":
      return `added ${who} to a Secrets project (${d})`
    case "secrets_member_change":
      return `changed ${who}'s Secrets role to ${d}`
    case "secrets_member_remove":
      return `removed ${who} from a Secrets project`
    case "secrets_token_create":
      return `made the Secrets token “${d}”`
    case "secrets_token_revoke":
      return `revoked the Secrets token “${d}”`
    case "secrets_cli_approve":
      return `signed in the command line on “${d}”`
    case "secrets_cli_deny":
      return `refused a command-line sign-in from “${d}”`
    case "secrets_cli_revoke":
      return `signed out the command line “${d}”`
    case "secrets_push_save":
      return `set up Secrets server push to ${d}`
    case "secrets_push_run":
      return `Secrets server push: ${d}`
    case "secrets_push_remove":
      return "removed a Secrets server push"
    case "secrets_ssh_key_add":
      return `added the SSH key ${d}`
    case "secrets_ssh_key_reveal":
      return `revealed the SSH private key ${d}`
    case "secrets_ssh_key_rename":
      return `renamed the SSH key ${d}`
    case "secrets_ssh_key_delete":
      return `deleted the SSH key ${d}`
    case "secrets_ssh_host_save":
      return `SSH host: ${d}`
    case "secrets_ssh_host_delete":
      return `removed the SSH host ${d}`
    case "secrets_ssh_ca_create":
      return `created the SSH CA ${d}`
    case "secrets_ssh_ca_rotate":
      return `rotated the SSH CA to ${d}`
    case "secrets_ssh_cert_issue":
      return `issued an SSH certificate: ${d}`
    case "secrets_ssh_session_start":
    case "secrets_ssh_session_end":
    case "secrets_ssh_session_refused":
      return d
    case "secrets_webhook_add":
      return `added the Secrets webhook ${d}`
    case "secrets_webhook_remove":
      return "removed a Secrets webhook"
    case "secrets_webhook_edit":
      return `changed a Secrets webhook: ${d}`
    case "secrets_webhook_test":
      return `tested a Secrets webhook: ${d}`
    case "secrets_push_list":
      return "listed the Secrets server pushes"
    case "secrets_webhook_list":
      return "listed the Secrets webhooks"
    case "secrets_share_list":
      return "listed their share links"
    case "secrets_cert_upload":
      return `uploaded the certificate ${d}`
    case "secrets_cert_delete":
      return `deleted the certificate ${d}`
    case "secrets_cert_download":
      return `downloaded a certificate: ${d}`
    case "secrets_cert_revoke":
      return `revoked the certificate ${d}`
    case "secrets_cert_issue":
      return `issued the certificate ${d}`
    case "secrets_ca_create":
      return `created the CA ${d}`
    case "secrets_ca_delete":
      return `deleted the CA ${d}`
    case "secrets_ca_chain":
      return `downloaded the chain of the CA ${d}`
    case "secrets_acme_account":
      return `added an ACME account: ${d}`
    case "secrets_acme_order":
      return `ordered a certificate: ${d}`
    case "secrets_dns_cred":
      return `saved the DNS credential ${d}`
    case "secrets_watch_add":
      return `started watching the certificate of ${d}`
    case "secrets_item_create":
      return `added the item ${d}`
    case "secrets_item_edit":
      return `edited the item ${d}`
    case "secrets_item_delete":
      return `deleted the item ${d}`
    case "secrets_item_reveal":
      return `opened the item ${d}`
    case "secrets_item_copy":
      return `copied from the item ${d}`
    case "secrets_item_download":
      return `downloaded the file item ${d}`
    case "secrets_item_totp":
      return `showed the one-time code of ${d}`
    case "secrets_dyn_conn_save":
      return `database connection ${d}`
    case "secrets_dyn_conn_delete":
      return `deleted the database connection ${d}`
    case "secrets_dyn_conn_test":
      return `tested a database connection: ${d}`
    case "secrets_dyn_lease":
      return `dynamic database credentials: ${d}`
    case "secrets_dyn_reveal":
      return `revealed database credentials: ${d}`
    case "secrets_dyn_renew":
      return `renewed a database lease: ${d}`
    case "secrets_dyn_revoke":
      return `database lease: ${d}`
    case "secrets_dyn_rotation_save":
      return `password rotation: ${d}`
    case "secrets_dyn_rotation_delete":
      return `removed a password rotation: ${d}`
    case "secrets_dyn_rotate":
      return `rotated a password: ${d}`
    default:
      return e.action
  }
}

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<{ member?: string; before?: string }>
}) {
  const { member, before } = await searchParams
  const where: SQL[] = []
  if (member) where.push(eq(auditEvents.targetId, member))
  const cut = before ? new Date(before) : null
  if (cut && !isNaN(+cut)) where.push(lt(auditEvents.at, cut))
  const rows = await db
    .select()
    .from(auditEvents)
    .where(and(...where))
    .orderBy(desc(auditEvents.at))
    .limit(PAGE + 1)
  const more = rows.length > PAGE
  const shown = rows.slice(0, PAGE)
  const older = new URLSearchParams({
    ...(member && { member }),
    before: shown.at(-1)?.at.toISOString() ?? "",
  })

  return (
    <AdminPage
      wide
      title="Audit log"
      description="What admins changed and who did it: approvals, roles, account recovery, vault deletes and settings. Kept for a year."
    >
      {member && (
        <p className="-mt-4 text-sm text-muted-foreground">
          Showing changes to {shown[0]?.targetName ?? "one member"}.{" "}
          <Link href="/admin/audit" className="underline underline-offset-4">
            Show everything
          </Link>
        </p>
      )}
      {shown.length === 0 ? (
        <p className="rounded-xl border border-dashed border-input px-4 py-8 text-center text-sm text-muted-foreground">
          Nothing yet. Changes admins make show up here.
        </p>
      ) : (
        <ul className={`${FRAME} divide-y`}>
          {shown.map((e) => {
            const who = e.targetName ?? "a deleted account"
            return (
              <li
                key={e.id}
                className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-baseline sm:gap-4"
              >
                <time
                  dateTime={e.at.toISOString()}
                  className="shrink-0 text-xs text-muted-foreground tabular-nums sm:w-40"
                >
                  {when.format(e.at)}
                </time>
                <div className="grid min-w-0 gap-0.5">
                  <p className="text-sm">
                    <span className="font-medium">{e.actorName}</span>{" "}
                    {sentence(e, who)}
                    {!e.actorId && (
                      <span className="text-muted-foreground">
                        {" "}
                        (account since deleted)
                      </span>
                    )}
                  </p>
                  {e.action === "settings" && e.detail && (
                    <p className="font-mono text-xs break-words text-muted-foreground">
                      {e.detail}
                    </p>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      {more && (
        <Link
          href={`/admin/audit?${older}`}
          className="self-start text-sm underline underline-offset-4"
        >
          Older
        </Link>
      )}
    </AdminPage>
  )
}
