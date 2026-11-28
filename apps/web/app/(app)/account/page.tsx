import {
  CheckCircleIcon,
  ShieldCheckIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react/dist/ssr"
import { desc, eq } from "drizzle-orm"
import Link from "next/link"
import { redirect } from "next/navigation"

import { AndroidDownload } from "@/components/android-download"
import { AppPasswords } from "@/components/app-passwords"
import { AvatarPicker } from "@/components/avatar-picker"
import { DeviceAccounts } from "@/components/device-accounts"
import { DeviceLink } from "@/components/device-link"
import { FaceGrouping } from "@/components/face-grouping"
import { PartnerSettings } from "@/components/partner-settings"
import { AddPasskey, PasskeyList } from "@/components/passkeys"
import { PasswordForm } from "@/components/password-form"
import { Devices } from "@/components/secrets/device-panel"
import { SignInMethods } from "@/components/sign-in-methods"
import { buttonVariants } from "@/components/ui/button"
import { SubmitButton } from "@/components/submit-button"
import { ResendVerification } from "@/components/resend-verification"
import { TwoFactorManage, TwoFactorSetup } from "@/components/two-factor"
import { Badge } from "@/components/ui/badge"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { androidRelease } from "@/lib/android-release"
import { aiFlags } from "@/lib/ai"
import { enabledProviders, passkeyStatus } from "@/lib/auth"
import { db } from "@/lib/db"
import {
  ADMIN_KINDS,
  account,
  appPasswords,
  passkey,
  user,
} from "@/lib/db/schema"
import { appUrl, emailEnabled } from "@/lib/email"
import { channelPrefs } from "@/lib/notify"
import { OIDC_ID, getOidcConfig } from "@/lib/oidc"
import { deviceAccounts, getSession, isAdmin } from "@/lib/session"
import { getPartners } from "@/lib/services/partners"
import { listPhones } from "@/lib/services/phone-backup"
import { listCliTokens, tokenPolicy } from "@/lib/secrets/tokens"
import { getSettings } from "@/lib/signup"
import { setNotificationPrefs, setVaultLock } from "./actions"

const KIND_LABEL = {
  shared: "Something is shared with me",
  access_changed: "My access to something changes",
  access_removed: "Someone removes my access",
  file_drop: "Files arrive through my file-drop links",
  edits: "Editors change things in my shared folders (at most hourly)",
  transfer: "Someone offers me ownership of an item",
  transfer_download: "Someone downloads a transfer I sent (at most hourly)",
  comment: "Comments: a new thread on my file, a reply in my thread, or a mention",
  album: "Someone shares an album with me or adds photos to one (at most hourly)",
  partner: "Someone shares their photos with me, or accepts mine",
  signup_request: "Someone asks to join this Nimbus",
  service_health: "A service goes down or comes back (Admin → Health)",
  backup: "A backup fails, warns, or hasn't run (Admin → Backups)",
  app_password: "A new app password is made for my account",
  s3_key: "An S3 access key is made, rotated, changed or disabled, is due for rotation, or is about to expire",
  git_backup: "Git Backup fails twice in a row, or a git connection's token is about to expire",
  convert_done: "A file finishes converting, or fails (Media Converter)",
  archive_failed: "A saved page fails to capture twice in a row (Website Archiver)",
  server_backup: "A server backup fails twice in a row (More → Server Backup)",
  virus_found: "A file is found to contain a virus (when virus scanning is on)",
  import_done: "My first import from a cloud service finishes (More → Cloud import)",
  import_failed: "A scheduled import fails twice in a row (More → Cloud import)",
  storage_low: "My storage is nearly full (90%)",
  phone_backup: "My phone hasn't backed up contacts or calendar for 7 days",
  document_expiring: "A document is about to expire or fall due (Documents)",
  registry_token: "A new container registry token is made for my account",
  registry_cleanup: "A registry cleanup policy removes tags or images from my namespace",
  registry_quota: "My registry namespace is nearly out of storage (90%)",
  registry_scan: "A registry image scan finds critical vulnerabilities",
  registry_connection: "A saved git connection for registry builds is about to expire (7 days before)",
  registry_build: "An image build I started fails or is stopped (or finishes, for builds I start by hand)",
  registry_mirror: "A registry mirror's upstream tag changes, or a cleanup rule or mirror fails twice in a row (More → Registry tools)",
  secrets: "Secrets: change and access requests, rotation reminders, expiring tokens, project invites",
} as const

const PROVIDER = { google: "Google", github: "GitHub" } as Record<
  string,
  string
>

export default async function AccountPage() {
  const session = await getSession()
  if (!session) redirect("/sign-in")
  const me = session.user
  const [linked, email, settings, prefs, [lock], apps, release, keys, keyStatus] =
    await Promise.all([
      db
        .select({ id: account.id, providerId: account.providerId })
        .from(account)
        .where(eq(account.userId, me.id)),
      emailEnabled(),
      getSettings(),
      channelPrefs(me.id),
      db
        .select({
          minutes: user.vaultLockMinutes,
          webdavOff: user.webdavDisabled,
        })
        .from(user)
        .where(eq(user.id, me.id)),
      db
        .select()
        .from(appPasswords)
        .where(eq(appPasswords.userId, me.id))
        .orderBy(desc(appPasswords.createdAt)),
      androidRelease(),
      db
        .select({ id: passkey.id, name: passkey.name, at: passkey.createdAt })
        .from(passkey)
        .where(eq(passkey.userId, me.id))
        .orderBy(passkey.createdAt),
      passkeyStatus(),
    ])
  const partner = await getPartners(me)
  const ai = await aiFlags(me.id)
  const phones = await listPhones(me)
  const [cliPolicy, cliTokens] = await Promise.all([tokenPolicy(), listCliTokens(me.id)])
  const { require2fa, multiAccount } = settings
  const day = (d: Date) =>
    d.toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" })
  const password = linked.some((a) => a.providerId === "credential")
  const [offered, oidc] = await Promise.all([
    enabledProviders(),
    getOidcConfig(),
  ])
  const names: Record<string, string> = {
    ...PROVIDER,
    [OIDC_ID]: oidc.name,
  }
  const providers = linked
    .map((a) => names[a.providerId])
    .filter(Boolean)
    .join(" and ")
  const has = (id: string) => linked.find((a) => a.providerId === id)?.id
  // What's turned on, plus anything still linked from before.
  const methods = [
    { id: "credential", label: "Password", on: true },
    { id: "google", label: "Google", on: offered.google && !offered.only },
    { id: "github", label: "GitHub", on: offered.github && !offered.only },
    { id: OIDC_ID, label: oidc.name, on: Boolean(offered.oidc) },
  ]
    .filter((m) => m.on || has(m.id))
    .map(({ id, label }) => ({ id, label, accountId: has(id) }))

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">Account</h1>
        <p className="text-sm text-muted-foreground">
          How you sign in to this Nimbus, and how that&apos;s protected.
        </p>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <AvatarPicker
              name={me.name}
              image={me.image}
              providerImage={me.providerImage}
            />
            <div className="grid min-w-0 gap-0.5">
              <p className="truncate font-medium">{me.name}</p>
              <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <span className="truncate">{me.email}</span>
                {me.emailVerified ? (
                  <Badge variant="outline">
                    <CheckCircleIcon weight="fill" className="text-brand" />
                    Verified
                  </Badge>
                ) : (
                  <Badge variant="outline">Not verified</Badge>
                )}
              </p>
            </div>
          </div>
          {!me.emailVerified && email && (
            <div className="flex flex-col gap-3 border-t pt-4">
              <p className="text-sm text-muted-foreground">
                Confirm this address so you can later sign in with Google or
                GitHub using the same email.
              </p>
              <ResendVerification />
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Signed-in accounts on this browser
          </CardTitle>
          <CardDescription>
            Switch between them from the account menu, or with Ctrl+Shift+1 to
            5.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <DeviceAccounts
            meId={me.id}
            accounts={await deviceAccounts()}
            canAdd={multiAccount}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Sign-in methods</CardTitle>
          <CardDescription>
            Connect a provider to sign in with it too. Its email must match this
            account&apos;s.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SignInMethods methods={methods} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Password</CardTitle>
          <CardDescription>
            {password
              ? "Changing it signs you out everywhere else."
              : `You sign in with ${providers || "a provider"}, so Nimbus doesn't keep a password for you.`}
          </CardDescription>
        </CardHeader>
        {password && (
          <CardContent>
            <PasswordForm />
          </CardContent>
        )}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            Two-factor authentication
            {me.twoFactorEnabled && (
              <Badge variant="outline">
                <ShieldCheckIcon weight="fill" className="text-brand" />
                On
              </Badge>
            )}
          </CardTitle>
          <CardDescription>
            {me.twoFactorEnabled
              ? "Signing in also asks for a code from your authenticator app."
              : "Ask for a code from your phone after you sign in, so a leaked password or provider account alone can't get in."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {me.twoFactorEnabled ? (
            <TwoFactorManage locked={require2fa} password={password} />
          ) : (
            <>
              {require2fa && (
                <p className="flex items-center gap-2 text-sm">
                  <WarningCircleIcon className="size-4 text-muted-foreground" />
                  Your admin requires two-factor on this Nimbus.
                </p>
              )}
              <TwoFactorSetup password={password} />
            </>
          )}
        </CardContent>
      </Card>

      <Card id="passkeys" className="scroll-mt-20">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            Passkeys
            {keys.length > 0 && <Badge variant="outline">{keys.length}</Badge>}
          </CardTitle>
          <CardDescription>
            {keyStatus.available
              ? "Sign in with your fingerprint, face or screen lock instead of a password. A passkey also stands in for the two-factor code."
              : keyStatus.reason}
          </CardDescription>
        </CardHeader>
        {keyStatus.available && (
          <CardContent className="flex flex-col gap-4">
            {keys.length > 0 && (
              <PasskeyList
                items={keys.map((k) => ({
                  id: k.id,
                  name: k.name || "Passkey",
                  created: k.at ? day(k.at) : "earlier",
                }))}
              />
            )}
            <AddPasskey />
          </CardContent>
        )}
      </Card>

      {settings.deviceLinks && (
        <Card id="sign-in-device">
          <CardHeader>
            <CardTitle className="text-base">Sign in on your phone</CardTitle>
            <CardDescription>
              Add the Nimbus app without typing your password on it. You&apos;ll
              approve the device here.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <DeviceLink />
            {release && (
              <div className="mt-4 border-t pt-4">
                <AndroidDownload release={release} />
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {phones.length > 0 && (
        <Card id="phone-backup" className="scroll-mt-20">
          <CardHeader>
            <CardTitle className="text-base">Phone backup</CardTitle>
            <CardDescription>
              Contacts and calendars your phones back up. Open one to read, compare or download them.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y">
              {phones.map((p) => (
                <li key={p.id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{p.deviceName}</p>
                    <p className="text-xs text-muted-foreground">
                      {[p.contacts && "Contacts", p.calendar && "Calendar"].filter(Boolean).join(" and ") || "Backup off"}
                      {" · "}
                      {p.copies.length} {p.copies.length === 1 ? "copy" : "copies"}
                    </p>
                  </div>
                  <Link href={`/account/phone-backup/${p.id}`} className={buttonVariants({ variant: "outline", size: "sm" })}>
                    Phone backup
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {settings.webdav && !lock?.webdavOff && (
        <Card id="connect">
          <CardHeader>
            <CardTitle className="text-base">Connect a device</CardTitle>
            <CardDescription>
              Open your files from a computer&apos;s file manager or an app
              over WebDAV. Vaults stay in the browser.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AppPasswords
              url={process.env.WEBDAV_URL ?? `${appUrl()}/dav`}
              email={me.email}
              items={apps.map((a) => ({
                id: a.id,
                name: a.name,
                scope: a.scope,
                lastFour: a.lastFour,
                created: day(a.createdAt),
                lastUsed: a.lastUsedAt ? day(a.lastUsedAt) : null,
                lastIp: a.lastIp,
              }))}
            />
          </CardContent>
        </Card>
      )}

      {(cliPolicy.cli || cliTokens.length > 0) && (
        <Card id="command-line" className="scroll-mt-20">
          <CardHeader>
            <CardTitle className="text-base">Command line</CardTitle>
            <CardDescription>
              Terminals signed in as you with <code className="font-mono text-[0.85em]">nimbus login</code>. Signing one out stops
              its token at once. Install and commands are on the{" "}
              <Link href="/cli" className="underline underline-offset-4 hover:text-foreground">
                Command line
              </Link>{" "}
              page.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Devices tokens={cliTokens} heading={false} />
          </CardContent>
        </Card>
      )}

      {ai.faces && (
        <Card id="face-grouping" className="scroll-mt-20">
          <CardHeader>
            <CardTitle className="text-base">Face grouping</CardTitle>
            <CardDescription>
              Nimbus finds faces in your own photos on this server and groups them into people you can name. Faces
              are never shared with other accounts.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <FaceGrouping initial={ai.facesOn} />
          </CardContent>
        </Card>
      )}

      <Card id="partner" className="scroll-mt-20">
        <CardHeader>
          <CardTitle className="text-base">Partner sharing</CardTitle>
          <CardDescription>
            Share all your photos with one person, like a partner or a parent. Theirs and yours
            then show up together in Photos. Locations stay private.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PartnerSettings first={partner} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Vault</CardTitle>
          <CardDescription>
            Unlocked vaults lock themselves when you leave this browser alone
            for a while.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            action={setVaultLock}
            className="flex flex-wrap items-end gap-3"
          >
            <label className="grid gap-2 text-sm font-medium">
              Lock after
              <select
                name="minutes"
                defaultValue={lock?.minutes ?? 15}
                className="h-9 rounded-md border border-input bg-input/30 px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                {[5, 15, 30, 60].map((m) => (
                  <option key={m} value={m}>
                    {m} minutes idle
                  </option>
                ))}
              </select>
            </label>
            <SubmitButton>Save</SubmitButton>
          </form>
        </CardContent>
      </Card>

      <Card id="notifications" className="scroll-mt-20">
        <CardHeader>
          <CardTitle className="text-base">Notifications</CardTitle>
          <CardDescription>
            {email
              ? "Choose where each kind reaches you: under the bell, by email, or both."
              : "Choose where each kind reaches you. This Nimbus can't send email yet, so email choices apply once an admin sets it up."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form action={setNotificationPrefs} className="flex flex-col gap-4">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground">
                  <th className="pb-2 text-left font-medium">Tell me when</th>
                  <th className="w-16 pb-2 font-medium">Bell</th>
                  <th className="w-16 pb-2 font-medium">Email</th>
                </tr>
              </thead>
              <tbody>
                {prefs
                  .filter(
                    (p) => !ADMIN_KINDS.includes(p.kind) || isAdmin(me.role)
                  )
                  .map((p) => (
                    <tr key={p.kind} className="border-t">
                      <td className="py-2.5 pr-3">{KIND_LABEL[p.kind]}</td>
                      {(["bell", "email"] as const).map((c) => (
                        <td key={c} className="py-2.5 text-center">
                          <input
                            type="checkbox"
                            name={`${p.kind}:${c}`}
                            defaultChecked={p[c]}
                            aria-label={`${KIND_LABEL[p.kind]}: ${c}`}
                            className="size-4 cursor-pointer align-middle accent-primary"
                          />
                        </td>
                      ))}
                    </tr>
                  ))}
              </tbody>
            </table>
            <SubmitButton className="self-start">Save</SubmitButton>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
