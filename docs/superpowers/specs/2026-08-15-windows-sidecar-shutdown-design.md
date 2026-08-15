# Windows Sidecar Shutdown Design

## Goal

Closing a clean LCDiff window must terminate the host and every bundled JVM
sidecar, and starting a sidecar on Windows must not create a console window.

## Scope

- Keep the existing eager sidecar warm-start and the current three-worker model.
- Stop the interactive, prefetch, and deep-search sidecars when Tauri emits its
  final exit event, before `App::run` terminates the host process.
- Apply `CREATE_NO_WINDOW` only to the Windows Java child process.
- Preserve the existing close confirmation for temporary targets, recovery,
  and staged changes.
- Add focused Rust regression coverage and a Windows process-tree smoke check.

## Design

`AppState` owns all three `SidecarClient` values. It will expose one
shutdown-only method that stops those clients. The Tauri run-event callback
will call that method when receiving `RunEvent::Exit`; this is the last point
where cleanup can run before Tauri invokes `std::process::exit`.

The Java sidecar already exits on stdin EOF while idle. Explicit shutdown is
still required because Tauri's direct process exit bypasses Rust destructors
and a sidecar can be handling a request instead of waiting for the next frame.
Shutdown remains best-effort at the final event boundary: poisoned worker locks
must not prevent the host process from exiting.

The sidecar spawn path will retain its piped stdin/stdout protocol. On Windows
only, it will add the standard `CREATE_NO_WINDOW` process creation flag to the
existing `Command`; no shell and no `javaw.exe` are introduced.

## Verification

- A Rust behavior test proves explicit shutdown kills a running sidecar, and a
  contract test proves shared shutdown covers all three worker fields without
  changing their ownership model.
- A Rust contract test proves the Windows-only creation flag remains in the
  Java spawn path and the run-event handler routes `RunEvent::Exit` to shared
  shutdown.
- The Windows smoke script records the warmed JVM PID, closes the packaged
  app's primary window, and fails unless both the host and recorded JVM exit
  within a bounded timeout.
- Existing frontend close-guard tests remain green.
