`Connection.ensureConnected()` no longer caches a failed connection attempt: after a transient failure, calling it again retries instead of rethrowing the first error forever.
