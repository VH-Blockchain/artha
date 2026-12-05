# ADR-009: Sign-In with Ethereum (EIP-4361) + short-lived JWT; hashed API keys

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-API-02, REQ-WAL-04, REQ-SEC-07

## Context

Users identify with wallets. We must never handle their keys (Rule 6) and must prevent signature replay.

## Decision

- **Login:** `GET /auth/nonce` (random, single-use, stored in Redis with a TTL) → the wallet signs an EIP-4361 message → `POST /auth/verify` checks the signature, domain, URI, chainId, nonce and expiry → it issues an **access JWT (15 min)** and an **httpOnly, Secure, SameSite refresh cookie** (rotated on every use).
- **Programmatic access:** API keys, shown once and stored as **SHA-256 hashes**, with scopes (`read`, `simulate`, `strategy:write`), revocable.
- **Roles:** `USER`, `ADMIN`. Admin routes are audit-logged.
- Smart-contract wallets: verify via ERC-1271 / ERC-6492 (viem `verifyMessage` handles both).

## Consequences

- **Positive:** No passwords or user secrets stored. Replay is blocked by single-use nonces and chainId binding.
- **Negative:** Needs JWT secret rotation and Redis for nonces.
- **Follow-ups:** P5.1–P5.3.
