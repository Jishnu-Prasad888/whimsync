<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

---

## Review guidelines

- **API Tenant & Error Contracts:** Verify frontend API calls pass `x-tenant-id` when targeting tenant-scoped endpoints in `apps/api` and handle the standard `{ success: false, error: { code, message, details? } }` error envelope cleanly.
- **Next.js App Router Boundaries:** Flag server-only credentials (`CLERK_SECRET_KEY`, DB/MinIO/Redis secrets) imported into Client Components (`"use client"`) or exposed via `NEXT_PUBLIC_*` variables.
- **Review Sandbox Constraint:** Do not fail or block a PR review solely because `node_modules/next/dist/docs/` is absent in a checkout without installed dependencies.
