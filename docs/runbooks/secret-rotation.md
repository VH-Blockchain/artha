# Runbook: rotate the JWT signing key (P7.5)

Access tokens are HS256 JWTs signed with `JWT_SECRET` and live `JWT_ACCESS_TTL_SECONDS` (default 15 min).
Refresh tokens are opaque and stored in Redis, so they don't depend on the signing key. Rotation therefore needs
no downtime and signs nobody out.

## Routine rotation (e.g. quarterly)

1. Generate the new key: `openssl rand -base64 48`.
2. In the secret manager, set:
   - `JWT_SECRET_PREVIOUS` = the current `JWT_SECRET`
   - `JWT_SECRET` = the new key
3. Roll the API replicas. New access tokens are signed with the new key; tokens issued before the switch
   still verify against `JWT_SECRET_PREVIOUS`.
4. After at least one access TTL (15 min by default), remove `JWT_SECRET_PREVIOUS` and roll again.

## Suspected key compromise

1. Set `JWT_SECRET` to a new key **without** setting `JWT_SECRET_PREVIOUS`, then roll the API. Every access
   token signed with the old key stops verifying immediately. Clients refresh transparently (the refresh
   cookie is unaffected) and get tokens signed with the new key.
2. If refresh tokens may also be exposed (Redis compromise), delete the refresh-token keys (`auth:rt:*` and `auth:rtfam:*`) as
   well. Every user must sign in again with their wallet.
3. Record the incident and the audit-log window in the security log.

## Verification

- `pnpm --filter @arb/api test` includes the rotation test (`auth.test.ts` › key rotation).
- After step 3, `GET /api/v1/auth/me` with a token issued before the switch returns 200; after step 4 it
  returns 401 and the dashboard refreshes the session silently.

Related: [operator-key-rotation.md](operator-key-rotation.md), [../security.md](../security.md).
