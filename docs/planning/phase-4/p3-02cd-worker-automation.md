# P3-02CD Worker Automation

- `ScheduledSubscriptionLifecycleService.sweepExpiredSubscriptions(batchSize = 200)` bounds batch size (`1..500`) and executes `public.fn_worker_sweep_expired_subscriptions($1)` inside `WorkerTransactionHelper.withWorkerTransaction` (`ft360_worker`).
- `fn_worker_sweep_expired_subscriptions` uses `FOR UPDATE SKIP LOCKED` and is idempotent across duplicate/concurrent runs.
- `ft360_app` cannot execute `fn_worker_sweep_expired_subscriptions` (`REVOKE ALL FROM PUBLIC, ft360_app`).
