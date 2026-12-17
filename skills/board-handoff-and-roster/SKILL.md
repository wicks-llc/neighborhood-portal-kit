---
name: board-handoff-and-roster
description: "Run safe HOA operations on Neighborhood Portal Kit: dry-run resident CSV syncs, move-out offboarding, two-admin board transitions, and D1 backup and recovery drills."
---

# Board handoff and roster care

HOA boards rotate every year or two, and homes change hands every few months. Use this skill so volunteers can keep the resident directory accurate and hand over the keys cleanly without locking anyone out or leaking resident records.

## Non-negotiable guardrails

- Never copy resident CSV files, D1 SQL dumps, or personal emails into tracked git files or worker logs.
- Never bypass the last-admin protection (`countOtherActiveAdmins`). Always promote the incoming steward before demoting the outgoing one.
- Never force-enable directory visibility on another household. Only a household's own resident can opt in.
- Take a remote D1 backup before every schema migration and before major roster cleanups.

## Task A: Safe resident CSV sync

1. Export the active owner/resident roster as CSV from the association's official management portal (`Name`, `Email`, `Address`, `Phone`, `Committee`). Keep the file outside the git repo (or inside gitignored `data/`).
2. In the live Admin tab under `Sync resident directory`, keep `Keep newly imported households hidden until they sign in and opt in` checked.
3. Click `Preview diff` first. Review:
   - New households and reactivated addresses (homes that sold to new buyers).
   - Unrecognized street warnings (fix misspelled street names in the CSV or add the street to `location.streets` so map pins land on the right block).
   - Archived email conflicts (previous owners stay archived unless explicitly restored).
   - Active residents absent from the CSV (only check boxes to offboard if the CSV is a complete active roster and you hold the `admin` role).
4. Enter a brief audit reason (for example `Spring 2027 roster sync`) and click `Apply import`. Existing neighbors' visibility toggles and bio notes stay untouched.
5. Delete the temporary CSV from Downloads once verified.

## Task B: Board officer rotation (zero-lockout handoff)

1. Confirm the incoming officer can sign in to the portal as a regular resident.
2. Have a current `admin` promote them to `admin` (or `board` for publish/approval duties only) in `Board and resident governance`, with a clear reason (`2027 annual board election`).
3. Confirm the incoming `admin` can view `#admin`, inspect the immutable `admin_audit_log`, and access the association's Cloudflare account, domain registrar, and GitHub repo.
4. Rotate `SESSION_SECRET` or `VAPID_*` only if an outgoing steward's device or credentials might have been exposed (see `SECURITY.md`).
5. Demote the outgoing `admin` to `board` or `resident`. Their active sessions revoke immediately and `role.changed` is recorded in `admin_audit_log`.
6. Check that at least two active `admin` accounts from two separate households remain.

## Task C: Quarterly D1 backup and local restore drill

Run a backup to a gitignored `.local.sql` file and verify it restores cleanly into a temporary local D1 directory:

```sh
npx wrangler d1 export DB --remote --output="backup-portal-$(date +%Y%m%d).local.sql"
mkdir -p .wrangler/dr-test
npx wrangler d1 execute DB --local --persist-to=.wrangler/dr-test --file="backup-portal-$(date +%Y%m%d).local.sql"
npx wrangler d1 execute DB --local --persist-to=.wrangler/dr-test --command="SELECT (SELECT COUNT(*) FROM households) AS households, (SELECT COUNT(*) FROM residents WHERE status='active') AS active_residents, (SELECT COUNT(*) FROM admin_audit_log) AS audit_entries;"
rm -rf .wrangler/dr-test
```

Move the `.local.sql` backup to encrypted offline board storage and delete the local copy when done.
