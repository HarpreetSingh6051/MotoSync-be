# MotoSync final-build report

This branch is incomplete and is not ready for deployment. No security acceptance claim is verified. Docker is unavailable on this Windows host, Podman is unavailable, and WSL is uninstalled. The local acceptance command stops with "Missing required executable: docker". No migration was applied to a shared database.

## Task status

| Task | Status | Evidence |
| --- | --- | --- |
| 1 Baseline and harness | Partial | Real production child-process harness exists. Local Supabase/PostGIS runner is blocked by missing Docker. Backend typecheck and Nest compilation pass. Standard npm build stops during Prisma generation with EPERM on query_engine-windows.dll.node. ESLint lacks eslint.config.js. |
| 2 Security and integrity | Partial | Admission, transition, role authority, invite readmission, staff route and documentation changes implemented. Seven integration cases compile but cannot run on this host. |
| 3 Google Maps and proxies | Not done | Native map replacement, server Places/Routes proxies, terms/SKU review and key restrictions remain pending. |
| 4 Plan a ride | Not done | Sheet rebuild and server route metadata remain pending. |
| 5 UPI and settlements | Not done | Payment-method storage, allocation authorization and two-step settlement flow remain pending. |
| 6 Design polish | Partial | Existing redesign retained. Dev preview removed from release routing. No device screenshots or full token cleanup performed. |
| Final report | Partial | Available verification output saved. Full acceptance and device evidence remain unavailable. |

## Earlier findings

Every integration test below has **not reached its assertions in this environment**. Unit tests do not establish these security properties.

| Finding | Status | Implementation / test |
| --- | --- | --- |
| 2.1 Forged joins | Not verified | JoinRideDto now class-validated. New test "rejects forged join fields and terminal status edits through production validation". |
| 2.2 Guest permissions | Not verified | Existing RegisteredRiderGuard. New test "denies guest ride, expense and garage writes with real authentication". Allowed guest safety paths need more tests. |
| 2.3 Live admission / recursive policy | Partly | Gateway and REST require ongoing; migration 014 adds SECURITY DEFINER helper and clears inactive coordinates. Mobile live navigation first calls live/join. RLS test still pending. |
| 2.4 Revocation / presence | Partly | Five-second database revalidation checks passive sockets and all joined rooms on every process. RSVP maybe/out both revoke. Test "removes passive sockets on two processes after database session revocation" added. Multi-process presence/broadcast transport remains local and needs work. A strict 15-second bound is unproven, particularly during database stalls. |
| 2.5 Captain authority | Partly | Gateway trusts rides.captain_id plus ongoing/live participation. Existing role reassignment transaction retained. Command matrix integration cases pending. |
| 2.6 Invites | Partly | Old participant rows no longer bypass current invite requirement. Existing restart test uses separate processes. Expired/revoked/used-up replay cases and every-path rate-limit coverage pending. |
| 2.7 Ride state | Partly | PATCH DTO removes status. Dedicated POST end/cancel and start update status plus live flags transactionally. Terminal-edit test added. Concurrent-transition cases pending. |
| 2.8 Final seat | Not verified | Existing row lock retained. Test races join against RSVP in independent child processes. |
| 2.9 SOS | Not fixed | Durable incident, acknowledgement/resolution and reconnect delivery remain pending. |
| 2.10 Location lifecycle | Partly | Migration clears inactive coordinates. Lease, stationary prompt, single watcher lifecycle and retention purge remain pending. |
| 2.11 Expenses | Not fixed | Integer immutable allocations, currency separation and idempotent transfer ledger remain pending. Existing outsider settlement test retained. |
| 2.12 Uploads | Not fixed | Multipart authorization, signature validation and private signed URL lifecycle need implementation/testing. |
| 2.13 Profile/account | Partly | Staff directory moved to admin/users to avoid users/me shadowing. Stats, deletion, notifications and push cleanup remain pending. |
| 2.14 Hardening | Partly | Production Swagger defaults off, socket CORS uses allowlist, env example uses placeholders. Migration 007 default credential neutralization and one-time bootstrap remain pending. Applied migrations were not edited. |

## Migration 014

Apply only after 001–013, using the established migration mechanism. It replaces the recursive participant SELECT policy with a fixed-search-path SECURITY DEFINER helper. The helper derives the viewer from auth.uid(). A trigger clears last_coords and speed when live_active is false, and existing inactive coordinates are cleared.

Safe rollback requires a new migration. Remove the clear_inactive_coordinates trigger/function only after stopping location writes. Replace participants_select with a self-only policy before dropping has_live_ride_access. Do not restore the recursive policy from 013. Cleared coordinates cannot be reconstructed. Back up schema and data before rollout. This SQL has not run against PostGIS here.

## Decisions

- Kept the applied migrations immutable despite the conflicting request to remove the password from migration 007. Neutralization must be a new migration plus environment-specific rotation.
- Chose database polling for revocation. This avoids introducing Redis infrastructure but does not solve cross-process telemetry fanout or globally aggregated presence.
- Kept PostgreSQL/Supabase integration tests separate from the existing unit test command. Unit tests run with explicit testPathIgnorePatterns and are reported separately.
- Did not terminate the user's backend process to unlock Prisma's DLL. Nest compilation with the existing generated client succeeds.
- Full local Supabase supplies real auth/storage schemas to the harness. There are no test SQL stubs for these services.
- Both final-build branches were created from the current main checkouts. Rider main already contained the ui-redesign merge.

## Commands and output

Raw output is in docs/verification. Run the following from the backend after installing Docker Desktop with Linux containers and the Supabase CLI on PATH.

```powershell
npm ci
npx prisma generate
npm run test:batch1b
npm run build
npx tsc --noEmit
npx eslint src --no-fix
```

The runner creates a disposable local Supabase project, applies every SQL migration verbatim using psql with ON_ERROR_STOP, checks migration history and PostGIS, then starts the real compiled main.js in independent child processes. It stops the disposable stack afterward.

The repository still needs an ESLint flat configuration. Production deployment remains blocked until the acceptance assertions and remaining feature work are complete.


## Evidence index

- src/modules/rides/rides.controller.ts:83 — export class JoinRideDto
- src/modules/rides/rides.controller.ts:397 — private async finishRide
- src/modules/rides/rides.controller.ts:416 — async startRide
- src/modules/rides/rides.controller.ts:704 — async joinLive
- src/live.gateway.ts:189 — private async ensureSessionValid
- src/live.gateway.ts:525 — const isCaptain =
- src/rider-auth/invite.service.ts:261 — !inviteId
- src/auth/batch2-integration.spec.ts:97 — rejects forged join fields
- src/auth/batch2-integration.spec.ts:116 — denies guest ride
- src/auth/batch2-integration.spec.ts:127 — removes passive sockets
- src/auth/batch2-integration.spec.ts:187 — two Nest processes
- src/modules/users/users.controller.ts:4 — @Controller('admin/users')
- supabase/migrations/014_live_access.sql:3 — create or replace function
