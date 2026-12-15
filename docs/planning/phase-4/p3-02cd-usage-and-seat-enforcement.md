# P3-02CD Usage Metering & Seat Enforcement

- `GET /api/v1/workspace/entitlements/usage` (`tenant:organization:read`)
- `POST /api/v1/workspace/entitlements/usage/record` (`tenant:organization:manage`) — idempotent via `UNIQUE (tenant_id, meter_key, idempotency_key)` on `usage_records`, atomic upsert on `usage_meters`, enforces `USAGE_LIMIT_EXCEEDED` (`403`), and emits `platform.usage.threshold_crossed.v1` at `>= 80%` of limit.
- `GET /api/v1/workspace/entitlements/seats` (`tenant:organization:read`) — returns `{ tenantId, usedSeats, seatLimit, remainingSeats }`.
- `TenantInvitationsService.issueInvitationInTransaction` invokes `UsageMeteringService.assertSeatAvailableInTx(tx, ctx.tenantId, 1)` to enforce `SEAT_LIMIT_EXCEEDED` (`403`) on new invitations.
