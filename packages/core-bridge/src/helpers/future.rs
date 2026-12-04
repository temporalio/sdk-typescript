use std::{
    io::Write,
    pin::Pin,
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

use neon::{prelude::Context, result::JsResult, types::JsPromise};
use tracing::warn;

use crate::helpers::{BridgeError, IntoThrow, TryIntoJs};

pub struct BridgeFuture<R: TryIntoJs + Send + 'static> {
    future: Pin<Box<dyn Future<Output = Result<R, BridgeError>> + Send + 'static>>,
    tokio_handle: tokio::runtime::Handle,
    diagnostic: Option<PromiseDiagnostic>,
}

fn diagnostics_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        std::env::var("TEMPORAL_TRACE_NATIVE_CALLS")
            .is_ok_and(|value| value.eq_ignore_ascii_case("true"))
    })
}

// Write directly to stderr: the runtime's buffered log exporter may already be gone.
pub(crate) fn trace_native(message: std::fmt::Arguments<'_>) {
    if diagnostics_enabled() {
        // Format first so Node's concurrent stderr writes cannot split our fields.
        let line = format!(
            "[native-lifecycle time={:?} pid={}] {message}\n",
            std::time::SystemTime::now(),
            std::process::id()
        );
        let _ = std::io::stderr().write_all(line.as_bytes());
    }
}

struct PromiseDiagnostic {
    id: u64,
    runtime: usize,
    operation: &'static str,
    phase: &'static str,
}

impl PromiseDiagnostic {
    fn event(&mut self, phase: &'static str) {
        self.phase = phase;
        trace_native(format_args!(
            "promise={} runtime={:#x} operation={} phase={phase}",
            self.id, self.runtime, self.operation
        ));
    }
}

impl Drop for PromiseDiagnostic {
    fn drop(&mut self) {
        if self.phase != "settlement-enqueued" {
            trace_native(format_args!(
                "UNSETTLED promise={} runtime={:#x} operation={} last_phase={} panicking={}",
                self.id,
                self.runtime,
                self.operation,
                self.phase,
                std::thread::panicking()
            ));
        }
    }
}

impl<R: TryIntoJs + Send + 'static> BridgeFuture<R> {
    #[must_use]
    pub fn new(
        future: Pin<Box<dyn Future<Output = Result<R, BridgeError>> + Send + 'static>>,
        runtime: usize,
        operation: &'static str,
    ) -> Self {
        static SEQUENCE: AtomicU64 = AtomicU64::new(1);
        let diagnostic = diagnostics_enabled().then(|| {
            let mut diagnostic = PromiseDiagnostic {
                id: SEQUENCE.fetch_add(1, Ordering::Relaxed),
                runtime,
                operation,
                phase: "created",
            };
            diagnostic.event("created");
            diagnostic
        });
        Self {
            future,
            tokio_handle: tokio::runtime::Handle::current(),
            diagnostic,
        }
    }
}

impl<R: TryIntoJs + Send + 'static> TryIntoJs for BridgeFuture<R> {
    type Output = JsPromise;

    fn try_into_js<'a>(self, cx: &mut impl Context<'a>) -> JsResult<'a, JsPromise> {
        let cx_channel = cx.channel();
        let (deferred, promise) = cx.promise();

        // Capture before spawning so cancellation before the first poll is visible too.
        let mut diagnostic = self.diagnostic;
        self.tokio_handle.spawn(async move {
            if let Some(diagnostic) = &mut diagnostic {
                diagnostic.event("first-polled");
            }
            let result = self.future.await;
            if let Some(diagnostic) = &mut diagnostic {
                diagnostic.event("future-returned");
            }
            let send_result = deferred.try_settle_with(&cx_channel, move |mut cx| {
                result.into_throw(&mut cx)?.try_into_js(&mut cx)
            });
            if let Err(err) = send_result {
                trace_native(format_args!(
                    "Failed to enqueue JS Promise settlement: {err:?}"
                ));
                warn!("Failed to complete JS Promise: {err:?}");
            } else if let Some(diagnostic) = &mut diagnostic {
                diagnostic.event("settlement-enqueued");
            }
        });

        Ok(promise)
    }
}
