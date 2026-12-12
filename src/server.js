#!/usr/bin/env node
'use strict';

const config = require('./config');
const { createApp } = require('./app');

const { server, pool, artifacts } = createApp();

server.listen(config.port, config.host, () => {
  console.log(`seat board listening on http://${config.host}:${config.port}`);
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), config.cancelGraceMs + 2000);
  force.unref();
  server.close();
  await pool.shutdown();
  artifacts.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
