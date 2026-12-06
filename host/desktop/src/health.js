'use strict';

/**
 * Liveness probes (T16 item 4). Logging and status only: nothing is killed,
 * because killing the bridge or daemon during a show is worse than a hung
 * one. Probes pause while a show is running.
 */

const net = require('net');
const http = require('http');
const { logger } = require('./log');

const PROBE_MS = 10000;
const FAILS_BEFORE_UNRESPONSIVE = 3;

function tcpProbe(port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    const done = (ok) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function httpProbe(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(!!res.statusCode && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
  });
}

/**
 * @param {object} opts
 * @param {Supervisor} opts.supervisor
 * @param {() => string} opts.showState
 * @param {Record<string, () => Promise<boolean>>} opts.probes  service name -> probe
 */
function startHealthProbes({ supervisor, showState, probes }) {
  const fails = new Map();
  let busy = false;
  const tick = async () => {
    if (busy || supervisor.shuttingDown || showState() === 'running') return;
    busy = true;
    try {
      const status = supervisor.status();
      for (const [name, probe] of Object.entries(probes)) {
        if (!status[name]?.running) {
          fails.set(name, 0);
          continue;
        }
        const ok = await probe();
        const n = ok ? 0 : (fails.get(name) || 0) + 1;
        const prev = fails.get(name) || 0;
        fails.set(name, n);
        if (n === FAILS_BEFORE_UNRESPONSIVE) {
          logger.warn(`health: ${name} (pid ${status[name].pid}) is running but not answering`);
          supervisor.setUnresponsive(name, true);
        } else if (n === 0 && prev >= FAILS_BEFORE_UNRESPONSIVE) {
          logger.info(`health: ${name} is answering again`);
          supervisor.setUnresponsive(name, false);
        }
      }
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, PROBE_MS);
  return { stop: () => clearInterval(timer) };
}

module.exports = { startHealthProbes, tcpProbe, httpProbe };
