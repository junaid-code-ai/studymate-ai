# StudyMate AI — remaining production gates

This document tracks work that cannot be safely completed from the application repository alone. It is intentionally explicit: a green build is not proof that the hosted service is production-ready.

## Completed in source / CI

- Storage download proxy requires an authenticated session and verifies the exact storage key belongs to that user.
- The proxy fails closed when ownership lookup fails, rejects malformed/non-HTTPS signed download URLs, disables caching/referrer leakage, and bounds the presign request timeout.
- Document update helpers require both document ID and owner ID.
- Session tokens are checked against the configured application ID; OAuth state nonce comparison is timing-safe.
- body-parser is pinned to 1.20.9 and Vite to 7.3.8 in the regenerated lockfile. Compressed request bodies are also rejected as defense-in-depth.
- Express 4.22.3 and proxy-addr 2.0.8 address the Express request-proxy advisory.
- Vitest 4.1.12 removes the vulnerable Vitest 2.x/Vite 5.x/tinypool test dependency chain.
- Updated tRPC, MySQL2, Drizzle ORM, Axios, Zod, NanoID, PostCSS, Rollup, DOMPurify, Browserslist and source-map-js to patched versions.
- Patched remaining high-severity dependency findings in picomatch, lodash and lodash-es.
- Removed unused AWS SDK packages that pulled in vulnerable fast-xml-parser, plus unused package-manager/tool dependencies.
- Development Vite request paths are normalized and allowed hosts are restricted to the configured list.
- The development debug collector is dev-only and redacts authorization/cookie headers before logging.
- Processing recovery lease increased from 3 to 10 minutes.
- UI error stacks are no longer shown to end users; browser zoom is not disabled.
- Weekly Dependabot updates are configured.

These source changes still require the current PR's dependency-audit CI run and staging verification before they can be considered release-approved.

## Still blocked on storage-provider contract and hosted configuration

### 1. Replace Base64 JSON uploads with direct-to-storage uploads

Current browser flow reads the whole PDF as a data URL and sends Base64 through tRPC/JSON. A 50 MB PDF becomes roughly 67 MB of JSON payload and causes extra browser/server memory copies.

Required before implementing safely:
- Confirm the exact Forge presign PUT response contract and required headers.
- Confirm the hosted storage bucket CORS policy permits the app origin to PUT with the signed URL.
- Confirm signed PUT URL expiry and whether content length/type are signed.
- Add a server-issued, user-scoped upload intent and a finalize step that verifies the stored object before creating the document row.
- Keep a temporary compatibility path only if needed for already deployed clients.

Do not expose the Forge API credential to the browser.

### 2. Orphaned object cleanup

Today storage upload happens before the database insert. If the database insert fails, the uploaded object can remain orphaned.

No documented/verified Forge delete-object endpoint or SDK contract is present in this repository. Do not guess an endpoint or issue destructive requests. Once the provider confirms its delete API:
- Add a server-only delete helper with strict key validation.
- On DB registration failure, attempt deletion and log a correlation ID if cleanup fails.
- Add a scheduled reconciliation job for old unreferenced objects, with a dry-run mode and retention window.
- Test delete failures and ensure no user's object can be deleted using another user's key.

### 3. User-initiated document deletion and retention

There is currently no document deletion mutation/UI. Implement only after storage deletion is available:
- Verify ownership in the database for every delete.
- Delete the object first; only then delete the DB row, or use a tombstone state and retry queue so metadata is not lost when storage deletion fails.
- Require an explicit confirmation in the UI.
- Add account export/deletion workflow and document retention policy.
- Test cross-user deletion denial and storage/DB partial failures.

### 4. Processing reliability

- The processing lease is now 10 minutes to avoid stealing normal jobs. Add a proper queue/heartbeat if processing is moved to background workers.
- Add integration tests against the actual MySQL engine for concurrent claims, stale recovery, and ownership isolation.
- Add bounded per-user concurrency and upload quotas at the authenticated API boundary.
- Verify the hosted Manus runtime can reach the database, Forge storage, and AI generation provider; exercise a real PDF from upload through MCQ generation.

### 5. Hosted security and release verification

Before release, verify in the deployed environment (without exposing secret values):
- OAuth callback URL and allowed origins match the deployed domain.
- HTTPS is enforced and session cookies are Secure, HttpOnly, and appropriately SameSite.
- Session signing secret is strong, unique, and stable across instances.
- Forge credentials are server-side only; signed URLs are short-lived.
- Database backups, restore test, privacy policy, retention, and incident contact are configured.
- Two test accounts cannot access each other's PDFs, summaries, MCQs, or download links.
- Logout invalidates the browser session as expected.

## Release rule

Do not label StudyMate production-ready until all applicable gates above have evidence from the hosted environment. A successful type-check/build alone is insufficient.
