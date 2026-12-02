// Origin: sbe-reference/botoscope-engine/app.js -> SIGTERM/SIGINT/SIGQUIT handlers
// (ADAPT)
//
// The donor repeated the same teardown in three handlers. Here there is one
// shutdown() and the signals all point at it, which is also why web and worker
// can share this module instead of each growing their own copy
// (SOURCES, section 1).
//
// Two behaviours worth keeping in mind:
//
// * Shutting down is idempotent. A second Ctrl-C while the first is still
//   draining must not start a second teardown on half-closed resources.
//
// * There is a hard deadline. If a pool or a queue refuses to drain, the
//   process exits anyway - a container that will not stop gets killed with
//   less ceremony and less warning than this.

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGQUIT'];

export function registerShutdown({log, tasks, timeoutMs = 15_000}) {
  let running = false;

  async function shutdown(reason, exitCode = 0) {
    if (running) return;
    running = true;

    log.info(`Shutting down: ${reason}`);

    const killer = setTimeout(() => {
      log.error(`Shutdown did not finish in ${timeoutMs}ms, exiting anyway`);
      process.exit(exitCode === 0 ? 1 : exitCode);
    }, timeoutMs);
    killer.unref?.();

    for (const [name, task] of Object.entries(tasks)) {
      try {
        await task();
        log.debug(`Closed ${name}`);
      } catch (error) {
        // Keep going: one resource refusing to close must not leave the others
        // open as well.
        log.error(`Failed to close ${name}`, {error});
      }
    }

    clearTimeout(killer);
    log.info('Shutdown complete');
    process.exit(exitCode);
  }

  for (const signal of SIGNALS) {
    process.on(signal, () => shutdown(signal));
  }

  // An unhandled rejection leaves the process in a state nobody reasoned about.
  // Log it loudly and go down, rather than continue on unknown ground.
  process.on('unhandledRejection', (error) => {
    log.error('Unhandled promise rejection', {error});
    shutdown('unhandledRejection', 1);
  });

  process.on('uncaughtException', (error) => {
    log.error('Uncaught exception', {error});
    shutdown('uncaughtException', 1);
  });

  return shutdown;
}

export {SIGNALS};
