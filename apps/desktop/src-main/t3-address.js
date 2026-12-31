// Finding T3 Code, and deciding which addresses the T3 view may show. No Electron in here, so the
// tests can load it.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_ORIGIN = 'http://127.0.0.1:3773';

/** @returns {string|null} The origin of an http(s) address, or null */
const parseOrigin = (value) => {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return url.origin;
  } catch (e) {
    return null;
  }
};

const isLoopback = (origin) => {
  try {
    const {hostname} = new URL(origin);
    return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  } catch (e) {
    return false;
  }
};

/** Where the T3 Code running on this computer listens. The file has no secrets in it. */
const discoverOrigin = (home = process.env.T3CODE_HOME || path.join(os.homedir(), '.t3')) => {
  try {
    const runtime = JSON.parse(fs.readFileSync(path.join(home, 'userdata', 'server-runtime.json'), 'utf8'));
    const origin = parseOrigin(runtime.origin);
    if (origin && isLoopback(origin)) return origin;
  } catch (e) {
    // T3 Code is not running, or was never started
  }
  return DEFAULT_ORIGIN;
};

/** A pairing link made in T3 Code (Settings > Connections): https://host/pair#token=... */
const parsePairingLink = (text) => {
  const origin = parseOrigin(String(text).trim());
  if (!origin) return null;
  const url = new URL(String(text).trim());
  if (url.pathname !== '/pair' || !/^#token=[\w.~-]+$/.test(url.hash)) return null;
  return {origin, url: `${origin}/pair${url.hash}`};
};

/** The part of an address worth reopening next time: never a query or fragment, which can hold tokens. */
const restorablePath = (address, origin) => {
  try {
    const url = new URL(address);
    if (url.origin !== origin || url.pathname.startsWith('/pair')) return null;
    return url.pathname;
  } catch (e) {
    return null;
  }
};

module.exports = {DEFAULT_ORIGIN, parseOrigin, isLoopback, discoverOrigin, parsePairingLink, restorablePath};
