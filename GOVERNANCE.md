# Neighborhood Portal Kit governance

Role boundaries, board handoff procedures, resident lifecycle rules, and privacy consent controls for association deployments.

## Role model and permissions

Every active resident record in D1 holds one role (`resident`, `board`, or `admin`). Role checks run against D1 on every API request via `resolveSessionResident`, so role changes and session revocations take effect immediately without waiting for cookie expiry.

| Capability | Resident | Board | Admin |
|---|---|---|---|
| View private directory and map pins | Yes | Yes | Yes |
| Edit own household profile and per-person email/phone switches | Yes | Yes | Yes |
| Invite another adult to own household (capped at 6, audited) | Yes | Yes | Yes |
| Manage own alert frequency and push devices | Yes | Yes | Yes |
| Sign out all own devices (`POST /api/auth/logout-all`) | Yes | Yes | Yes |
| View Admin stats, delivery logs, roster, and audit log | No | Yes | Yes |
| Preview and publish neighborhood updates | No | Yes | Yes |
| Approve or deny pending access requests | No | Yes | Yes |
| Preview and apply non-destructive CSV roster syncs | No | Yes | Yes |
| Promote or demote resident roles (`resident`, `board`, `admin`) | No | No | Yes |
| Revoke another resident's active sessions | No | No | Yes |
| Offboard or restore residents and archive households | No | No | Yes |
| Apply household privacy suppression or safety lock | No | No | Yes |

## Last-admin protection

The portal enforces a hard guard against locking out all administrators (`countOtherActiveAdmins` in `src/governance.ts`). Any attempt to demote the last active `admin`, offboard the last active `admin`, or archive the household of the last active `admin` fails with `409 Conflict`.

Maintain at least two active `admin` seats across two separate households whenever possible. The Admin tab displays a warning banner whenever `active_admins` drops below two.

## Board handoff checklist

Follow this sequence whenever board officers rotate or a volunteer site steward steps down:

1. Verify the incoming board member has a verified active `resident` account and can sign in cleanly.
2. Have a current `admin` open the Admin tab, select `Role` on the incoming member under `Board and resident governance`, promote them to `admin` (or `board` for publish and approval duties only), and record a clear reason (for example `2027 annual board election`).
3. Confirm the incoming `admin` can open `#admin`, inspect `admin_audit_log`, and access GitHub, the Cloudflare account, domain registrar, and property management contacts.
4. Rotate `SESSION_SECRET` or `VAPID_*` secrets only if an outgoing steward's credentials or device may have been exposed (see [SECURITY.md](SECURITY.md)).
5. Have the outgoing `admin` demote themselves to `board` or `resident` (or have the incoming `admin` demote them). Demotion immediately revokes the demoted user's active sessions and records `role.changed` in `admin_audit_log`.
6. Confirm at least two active `admin` stewards remain listed in the Admin governance table.

## Resident onboarding and offboarding

New residents join through an HOA roster CSV import, an admin-approved `Request resident access` submission, or a self-service household invite (`POST /api/household/invite`) sent by an existing active adult at the same address. Household invites always create `resident` accounts with `show_email = 0` and `show_phone = 0`, enforce a cap of 6 active adults per household, reject emails already in use or previously archived, log `household.member_invited` in `admin_audit_log`, and email every active `board` and `admin` user so a mistaken or unwanted invite can be offboarded from the Admin tab. Access requests require review by a `board` or `admin` user against current property records before approval.

When a resident moves out or requests removal:

1. An `admin` opens `Board and resident governance` (or checks the resident during a full CSV roster diff preview) and triggers `Offboard` with a reason.
2. `offboardResident` sets `residents.status = 'archived'`, resets `role` to `'resident'`, deletes all rows in `sessions` and `auth_tokens` for that resident, deletes their `push_subscriptions`, disables email/push/SMS flags in `notification_prefs`, and records `resident.offboarded` in `admin_audit_log`.
3. If zero active residents remain in that `household_id`, the household is automatically set to `status = 'archived'` with all four visibility flags cleared (`0`).
4. Historical rows in `updates` (`published_by_resident_id`, `author_label`), `access_requests`, `delivery_log`, and `admin_audit_log` stay intact so past community updates never lose attribution.
5. When new buyers move into a previously archived address, CSV import or access approval reactivates the household record with fresh defaults and clears prior occupant notes while keeping former residents archived and invisible.
6. If a resident is restored (`POST /api/admin/residents/:id/restore`), they return as `active` with the `resident` role and hidden household visibility until they sign in and opt back in.

## Privacy consent boundaries

Public visitors never see resident names, emails, phone numbers, or home coordinates; `/api/directory` returns `401 Unauthorized` without a valid active session.

1. Newly CSV-imported households default to `hidden` (`show_in_directory = 0`, `show_on_map = 0`, `show_email = 0`, `show_phone = 0`) unless the admin explicitly selects directory visibility during import.
2. Self-requested access accounts honor the applicant's `optInDirectory` consent choice on the request form (unchecked by default).
3. Saving settings in `My home & privacy` (`PATCH /api/directory/me`) timestamps `households.privacy_consented_at`.
4. Subsequent CSV imports never overwrite existing visibility switches or `bio_note`.
5. Admin privacy overrides (`PATCH /api/admin/households/:id/privacy`) are strictly suppressive: an `admin` can turn visibility switches off, clear a `bio_note` or `committee_role`, or set `privacy_locked = 1` with an 8+ character audit reason, while attempts to force-enable visibility on another household return `403 Forbidden`. Only a resident of that household can opt in (unless `privacy_locked` is active).

## Official notices vs neighbor summaries

Each association configures its official management portal URL and contact details in `site.config.json` (`officialPortal` and `contacts`). Official HOA rules, recorded covenants, billing ledgers, ARC applications, and legal notices remain in the association's official system of record. Non-official updates and AI-assisted summaries carry explicit disclosure labels in both the UI and outgoing emails.
