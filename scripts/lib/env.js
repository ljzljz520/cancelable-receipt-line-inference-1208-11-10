'use strict';

// Allocator / heap tuning that must be present in the environment *before* the
// server process starts. A fixed mmap threshold stops glibc from dynamically
// raising it (which pins freed pages inside arenas); capping old-space keeps the
// main isolate's retained heap small. Applying these at spawn time — rather than
// re-exec'ing inside server.js — preserves the server PID for RSS measurement.
function tunedEnv(overrides = {}) {
  return {
    ...process.env,
    MALLOC_MMAP_THRESHOLD_: process.env.MALLOC_MMAP_THRESHOLD_ || '131072',
    MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || '4',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --max-old-space-size=24 --max-semi-space-size=2 --expose-gc`.trim(),
    ...overrides
  };
}

module.exports = { tunedEnv };
