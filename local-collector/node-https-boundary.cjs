'use strict';

const tls = require('node:tls');
const {requireThat} = require('./format.cjs');
const {target} = require('./transport.cjs');
const {requireOperationalRelease} = require('./release-fence.cjs');

const reviewed = '22.23.4';
const prohibited = /^(?:NODE_OPTIONS|NODE_DEBUG(?:_NATIVE)?|NODE_(?:EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED|USE_ENV_PROXY|V8_COVERAGE|INSPECT_RESUME_ON_START|PATH|COMPILE_CACHE|REDIRECT_WARNINGS|CHANNEL_FD|UNIQUE_ID)|OPENSSL_CONF|SSL_CERT_(?:FILE|DIR)|(?:HTTP|HTTPS|ALL|NO)_PROXY)$/i;

function checkRuntime(runtime) {
  requireThat(runtime.node === reviewed && runtime.platform === 'win32' &&
    Array.isArray(runtime.execArgv) && runtime.execArgv.length === 0 &&
    Array.isArray(runtime.envNames) && !runtime.envNames.some(name => prohibited.test(name)) &&
    runtime.inspectorActive === false, 'REVIEWED_NODE_RUNTIME_REQUIRED');
}

function nodeRequestOptions(profile, fixtureStart, options, runtime) {
  checkRuntime(runtime);
  const approved = new URL(target(profile, fixtureStart));
  const allowed = ['protocol','method','hostname','servername','port','path','agent','rejectUnauthorized',
    'minVersion','checkServerIdentity','headers'];
  requireThat(options && Object.keys(options).length === allowed.length &&
    allowed.every(key => Object.hasOwn(options, key)) &&
    options.protocol === 'https:' && options.method === 'GET' && options.hostname === approved.hostname &&
    options.servername === approved.hostname && options.port === 443 && options.agent === false &&
    options.rejectUnauthorized === true && options.minVersion === 'TLSv1.2' &&
    options.checkServerIdentity === tls.checkServerIdentity &&
    typeof options.path === 'string' && options.path.length <= 2048 &&
    options.path.startsWith(approved.pathname + approved.search) &&
    options.headers?.accept === 'application/json' && options.headers['accept-encoding'] === 'identity' &&
    Object.keys(options.headers).length === 2, 'NODE_HTTPS_OPTIONS_DENIED');
  const suffix = options.path.slice((approved.pathname + approved.search).length);
  if (profile === 'scoreboard') {
    requireThat(suffix === '', 'NODE_HTTPS_QUERY_DENIED');
  } else {
    const query = new URLSearchParams(suffix.slice(1));
    const key = query.get('apiKey');
    requireThat(suffix.startsWith('&') && [...query].length === 1 && key && key.length <= 256 &&
      /^[\x21-\x7e]+$/.test(key) && '&' + query.toString() === suffix, 'NODE_HTTPS_QUERY_DENIED');
  }
  return Object.freeze({...options, ca: tls.rootCertificates, maxHeaderSize: 16384});
}

function requestProduction(profile, fixtureStart, options, receive) {
  requireOperationalRelease();
  // This call site is unreachable in this candidate. Future reviewed releases
  // must keep this adapter the only Node production connector.
  const runtime = {
    node: process.versions.node, platform: process.platform, execArgv: process.execArgv,
    envNames: Object.keys(process.env), inspectorActive: Boolean(require('node:inspector').url())
  };
  return require('node:https').request(nodeRequestOptions(profile, fixtureStart, options, runtime), receive);
}

module.exports = {checkRuntime, nodeRequestOptions, requestProduction};
