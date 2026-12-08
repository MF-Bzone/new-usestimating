/* Run from a complete local checkout with locked dependencies installed.
 * Rebuilds .next once, then starts that same artifact with different runtime keys.
 * Does not submit forms, call Cloudflare, or use real Turnstile credentials. */
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '..');
const cli = require.resolve('next/dist/bin/next');
const version = require(path.join(root, 'package.json')).version;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const baseEnv = {
  ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
  TURNSTILE_SITE_KEY: '', NEXT_PUBLIC_TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '',
  INQUIRY_EMAIL_DISPATCH_ENABLED: 'false', SITE_INDEXING_ENABLED: 'false',
};
async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address(); server.close(); await once(server, 'close');
  return port;
}
async function runCase(label, keys, expected, checkPages = false) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [cli, 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: root, env: { ...baseEnv, ...keys }, stdio: 'inherit',
  });
  const exit = once(child, 'exit');
  try {
    let response;
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null) throw new Error('Next.js exited before the smoke check.');
      try { response = await fetch(`${origin}/api/turnstile/config`, { signal: AbortSignal.timeout(1500), cache: 'no-store' }); break; }
      catch { await sleep(250); }
    }
    assert.ok(response, 'No response from local production server');
    assert.equal(response.status, expected ? 200 : 503);
    assert.match(response.headers.get('cache-control'), /\bno-store\b/);
    assert.deepEqual(await response.json(), { siteKey: expected });
    if (checkPages) {
      const bundles = new Set();
      for (const route of ['/contact', '/request-quote']) {
        const page = await fetch(origin + route, { signal: AbortSignal.timeout(10000) });
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.ok(html.includes(`v${version}`), `${route}: incorrect footer version`);
        assert.ok(html.includes('inquiry-security-check'), `${route}: missing security component`);
        for (const match of html.matchAll(/<script\b[^>]*\bsrc="([^"\s]+\.js(?:\?[^"\s]*)?)"/g)) {
          if (match[1].startsWith('/_next/static/')) bundles.add(match[1].replaceAll('&amp;', '&'));
        }
      }
      assert.ok(bundles.size, 'No page scripts found');
      let foundRuntimeWidget = false;
      for (const url of bundles) {
        const response = await fetch(origin + url, { signal: AbortSignal.timeout(10000) });
        assert.equal(response.status, 200);
        const js = await response.text();
        assert.ok(!js.includes('synthetic-secret-never-expose'));
        if (js.includes('/api/turnstile/config')) {
          foundRuntimeWidget = true;
          assert.ok(!js.includes('NEXT_PUBLIC_TURNSTILE_SITE_KEY'));
        }
      }
      assert.ok(foundRuntimeWidget, 'No runtime widget found in served page scripts');
    }
    console.log(`PASS: ${label}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      const ended = await Promise.race([exit.then(() => true), sleep(5000).then(() => false)]);
      if (!ended) { child.kill('SIGKILL'); await exit; }
    }
  }
}
(async () => {
  assert.ok(fs.existsSync(path.join(root, 'src/app/api/turnstile/config/route.ts')));
  const build = spawnSync(process.execPath, [cli, 'build', '--webpack'], { cwd: root, env: baseEnv, stdio: 'inherit' });
  if (build.error) throw build.error;
  assert.equal(build.status, 0, 'Build without either public key failed');
  console.log('PASS: production build without public site keys');
  await runCase('missing keys => HTTP 503', {}, null);
  await runCase('legacy key supplied at runtime; both page bundles use endpoint', { NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'synthetic-fallback-key', TURNSTILE_SECRET_KEY: 'synthetic-secret-never-expose' }, 'synthetic-fallback-key', true);
  await runCase('preferred key supplied at runtime', { TURNSTILE_SITE_KEY: 'synthetic-primary-key' }, 'synthetic-primary-key');
  await runCase('preferred key takes precedence', { TURNSTILE_SITE_KEY: 'synthetic-primary-key', NEXT_PUBLIC_TURNSTILE_SITE_KEY: 'synthetic-fallback-key' }, 'synthetic-primary-key');
  console.log('PASS: all production HTTP smoke checks; actual browser challenge still requires a real staging key.');
})().catch(error => { console.error(error); process.exitCode = 1; });
