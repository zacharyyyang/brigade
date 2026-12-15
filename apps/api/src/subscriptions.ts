// One subscription signed in on several computers. An account row is a login on one computer, so
// a member's Claude Max signed in on their Mac and on the cloud computer is two rows with one
// usage: the usage menu shows it once, with the freshest reading of its logins. Only for showing
// it: Brigade can't always be sure two logins are one subscription (a Claude token can't tell its
// organization; the machine's own login can be switched to someone else outside Brigade), so each
// login keeps its own limits and threads choose among logins as before.
//
// Two rows are one subscription when they are the same member's, for the same provider, under the
// same email, and their CLIs did not name two different organizations (vendorOrg: Claude's
// organization, the ChatGPT account Codex's limits are counted on): one email can hold a personal
// plan and a team seat. Only the member's own rows: an email can be typed by whoever adds an
// account.

export type SubscriptionRow = {
  id: string
  memberId: string
  provider: string
  email: string | null
  vendorOrg: string | null
  createdAt: Date
}

const sameEmail = (a: string | null, b: string | null) =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase()

/** Whether two account rows are logins of one subscription. */
export const sameSubscription = (
  a: Omit<SubscriptionRow, 'id' | 'createdAt'>,
  b: Omit<SubscriptionRow, 'id' | 'createdAt'>,
) =>
  a.memberId === b.memberId &&
  a.provider === b.provider &&
  sameEmail(a.email, b.email) &&
  (!a.vendorOrg || !b.vendorOrg || a.vendorOrg === b.vendorOrg)

/**
 * Each row's subscription, named by the id of its oldest row. A row whose organization is unknown
 * (a Claude token can't tell) joins its email's logins only when they name a single organization:
 * under one email with a personal plan and a team seat, it can't be told which, so it stands alone
 * rather than take on the wrong one's limits.
 */
export function subscriptionIds(rows: SubscriptionRow[]): Map<string, string> {
  const ids = new Map<string, string>()
  const oldestFirst = [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  )
  const known = oldestFirst.filter((r) => r.vendorOrg)
  const unknown = oldestFirst.filter((r) => !r.vendorOrg)
  const heads: SubscriptionRow[] = []
  for (const row of known) {
    const head = heads.find((h) => sameSubscription(h, row))
    if (head) ids.set(row.id, head.id)
    else {
      heads.push(row)
      ids.set(row.id, row.id)
    }
  }
  for (const row of unknown) {
    const orgs = heads.filter((h) => h.vendorOrg && sameSubscription(h, row))
    // None known: the unknown ones of an email are one; one known: it's that one; several: alone.
    const head =
      orgs.length === 1
        ? orgs[0]
        : orgs.length === 0
          ? heads.find((h) => !h.vendorOrg && sameSubscription(h, row))
          : undefined
    if (head) ids.set(row.id, head.id)
    else {
      if (orgs.length === 0) heads.push(row)
      ids.set(row.id, row.id)
    }
  }
  return ids
}
