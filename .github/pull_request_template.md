## Summary

<!-- What does this change and why? Link the issue it resolves, e.g. "Fixes #12". -->

## Changes

-

## Testing

<!-- Tick what you ran; say how you verified anything else. -->
- [ ] `npm run typecheck && npm test && npm run build`
- [ ] `npm audit --omit=dev --audit-level=high`
- [ ] `helm lint charts/unified-observability-mcp` and `node scripts/check-manifests.mjs` (chart or catalog changes)
- [ ] `./scripts/e2e-smoke.sh` against a kind install (lifecycle, RBAC, chart or network changes)

## Security impact

<!-- New permissions, network access, credentials, or untrusted input handling? Write "None" if not. -->

## Documentation

- [ ] README / CONTRIBUTING updated, or not needed
