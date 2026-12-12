'use strict';

// Optional glibc malloc_trim hook. Reclaims freed malloc arenas back to the OS,
// which would otherwise stay resident after transient allocation bursts. The
// addon is best-effort: if it wasn't built (non-glibc, no compiler), we no-op.
let mallocTrim = () => 0;
try {
  // eslint-disable-next-line import/no-unresolved
  mallocTrim = require('../native/trim.node').mallocTrim;
} catch {
  mallocTrim = () => 0;
}

module.exports = { mallocTrim };
