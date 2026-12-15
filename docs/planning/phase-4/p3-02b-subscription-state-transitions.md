# P3-02B Subscription State Transitions

```
[CREATE] --> TRIALING (when startTrial && trialDays > 0)
         --> ACTIVE   (immediate activation)

TRIALING  --activate--> ACTIVE
TRIALING  --expire----> EXPIRED (terminal for reactivation)
TRIALING  --suspend---> SUSPENDED
TRIALING  --cancel----> CANCELLED (immediate) or cancelAtPeriodEnd=true

ACTIVE    --renew-----> ACTIVE (advances currentPeriodStart/End, applies pendingPlanId)
ACTIVE    --grace-----> PAST_DUE (sets graceEndsAt)
ACTIVE    --suspend---> SUSPENDED
ACTIVE    --cancel----> CANCELLED (immediate) or cancelAtPeriodEnd=true

PAST_DUE  --activate/renew--> ACTIVE
PAST_DUE  --expire/suspend--> EXPIRED | SUSPENDED

SUSPENDED --reactivate--> ACTIVE (only if currentPeriodEnd > now)
CANCELLED --reactivate--> ACTIVE (only if currentPeriodEnd > now)
EXPIRED   --reactivate--> REJECTED (409 SUBSCRIPTION_EXPIRED_CANNOT_REACTIVATE)
```

### Independent Module Items
- `subscription_items` can be added via `upgrade` or cancelled individually via `POST /:subscriptionId/items/:itemId/cancel`.
- Cancelling `crm` leaves `hrms` `ACTIVE` and entitled.
- Reusable worker helper `SubscriptionLifecycleService.transitionExpiryOrGraceInTx(tx, ...)` is exposed for P3-02C scheduled sweeps.
