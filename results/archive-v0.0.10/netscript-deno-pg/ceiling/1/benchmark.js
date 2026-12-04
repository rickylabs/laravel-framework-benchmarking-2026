import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

// Extended ceiling workload (100 -> 10,000 RPS over 3m) using k6 v2.3.0.
// Same 50/20/10/20 request mix, checks, and tags as k6/benchmark.js.

const base = __ENV.BASE_URL;
if (!base || !/^https?:\/\/[^/?#@]+$/.test(base)) {
  throw new Error('Set BASE_URL to an HTTP(S) origin without a path or trailing slash');
}

const startRps = 100;
const endRps = 10000;
const duration = '3m';
const timeout = '5s';

function scenario(operation, share, fn) {
  return {
    executor: 'ramping-arrival-rate',
    exec: fn,
    // Rates per 100 seconds preserve fractional shares.
    timeUnit: '100s',
    startRate: startRps * share,
    stages: [{ duration, target: endRps * share }],
    // Split the run's 200 preallocated and 1,500 maximum VUs by traffic share.
    preAllocatedVUs: (200 * share) / 100,
    maxVUs: (1500 * share) / 100,
    gracefulStop: timeout,
    tags: { phase: 'load', operation },
  };
}

export const options = {
  scenarios: {
    feed_latest: scenario('feed_latest', 50, 'latest'),
    feed_next: scenario('feed_next', 20, 'older'),
    feed_previous: scenario('feed_previous', 10, 'previous'),
    chirp_detail: scenario('chirp_detail', 20, 'detail'),
  },
  maxRedirects: 0,
  systemTags: ['proto', 'status', 'method', 'name', 'group', 'scenario', 'check',
               'expected_response', 'error', 'error_code', 'tls_version'],
  setupTimeout: '30s',
};

function header(headers, name) {
  const key = Object.keys(headers || {}).find((key) => key.toLowerCase() === name.toLowerCase());
  const value = key ? headers[key] : '';
  return Array.isArray(value) ? value.join(', ') : String(value);
}

function get(url, name, phase = 'load') {
  const response = http.get(url, {
    headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip' },
    timeout,
    redirects: 0,
    tags: phase === 'setup' ? { name, phase, operation: name } : { name, phase },
  });
  const responseGzip = header(response.headers, 'Content-Encoding').toLowerCase() === 'gzip';
  const varies = header(response.headers, 'Vary').toLowerCase().split(',').map((value) => value.trim()).includes('accept-encoding');
  const bypassed = header(response.headers, 'CF-Cache-Status').toLowerCase() === 'bypass';
  const validEncoding = responseGzip && (varies || bypassed);
  check(response, {
    'gzip response encoding': () => validEncoding,
  }, { phase });
  if (phase === 'setup' && !validEncoding) {
    throw new Error('Preflight requires gzip and either Vary: Accept-Encoding or Cloudflare cache bypass');
  }
  return response;
}

function parsed(response) {
  if (response.status !== 200 ||
      !(response.headers['Content-Type'] || '').toLowerCase().startsWith('application/json')) {
    return null;
  }
  try { return response.json(); } catch (_) { return null; }
}

function validChirp(chirp) {
  return chirp && Number.isSafeInteger(chirp.id) && chirp.id > 0 &&
    typeof chirp.text === 'string' && chirp.author &&
    Number.isSafeInteger(chirp.author.id);
}

function pageData(body) {
  if (!body) return null;
  if (Array.isArray(body.data) && Number.isSafeInteger(body.current_page)) {
    return { rows: body.data, page: body.current_page,
      next: body.next_page_url, previous: body.prev_page_url };
  }
  if (Array.isArray(body.results) && Number.isSafeInteger(body.count) && body.count >= 0) {
    return { rows: body.results, page: null, next: body.next, previous: body.previous };
  }
  return null;
}

function validPage(body, expectedPage = null) {
  const page = pageData(body);
  return page && page.rows.length === 50 && page.rows.every(validChirp) &&
    (expectedPage === null || page.page === null || page.page === expectedPage);
}

function pageUrl(value, page) {
  const paths = [`/api/v1/chirps?page=${page}`];
  if (page === 1) paths.push('/api/v1/chirps');
  for (const path of paths) {
    if (value === path || value === base + path) return base + path;
  }
  throw new Error('Expected a same-origin, server-issued numbered page link');
}

export function setup() {
  const first = parsed(get(`${base}/api/v1/chirps`, 'setup_feed', 'setup'));
  if (!validPage(first, 1)) throw new Error('Need a populated feed with at least 100 stable chirps');
  const next = pageUrl(pageData(first).next, 2);
  const second = parsed(get(next, 'setup_feed_next', 'setup'));
  if (!validPage(second, 2)) {
    throw new Error('Need a full second page');
  }
  return { next, previous: pageUrl(pageData(second).previous, 1),
           ids: pageData(first).rows.concat(pageData(second).rows).map((chirp) => chirp.id) };
}

function checkPage(response) {
  const body = parsed(response);
  check(response, { 'valid full feed page': () => !!validPage(body) }, { phase: 'load' });
}

export function latest() {
  checkPage(get(`${base}/api/v1/chirps`, 'GET /api/v1/chirps'));
}

export function older(fixture) {
  checkPage(get(fixture.next, 'GET /api/v1/chirps?page=next'));
}

export function previous(fixture) {
  checkPage(get(fixture.previous, 'GET /api/v1/chirps?page=prev'));
}

export function detail(fixture) {
  const iteration = exec.scenario.iterationInTest;
  const group = Math.floor(iteration / 5);
  const poolSize = iteration % 5 < 4 ? 20 : fixture.ids.length;
  const id = fixture.ids[group % poolSize];
  const response = get(`${base}/api/v1/chirps/${id}`, 'GET /api/v1/chirps/{chirp}');
  const body = parsed(response);
  check(response, { 'correct chirp detail': () => !!(validChirp(body) && body.id === id) },
        { phase: 'load' });
}
