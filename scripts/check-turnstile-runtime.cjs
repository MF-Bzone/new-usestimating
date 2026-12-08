/* Local regression only. Never uses real credentials or calls Cloudflare. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const isolated = process.argv.includes('--isolated');
const load = Module._load;
const oldTs = require.extensions['.ts'];
const oldFetch = global.fetch;
const envNames = ['TURNSTILE_SITE_KEY', 'NEXT_PUBLIC_TURNSTILE_SITE_KEY', 'TURNSTILE_SECRET_KEY', 'NODE_ENV'];
const oldEnv = Object.fromEntries(envNames.map(k => [k, process.env[k]]));
const files = [
  'src/features/inquiries/server/turnstile-config.ts',
  'src/features/inquiries/server/verify-turnstile.ts',
  'src/app/api/turnstile/config/route.ts',
  'src/features/inquiries/components/inquiry-turnstile.tsx',
];
Module._load = function (request, parent, main) {
  if (request === 'server-only') return {};
  // Only for dependency-limited source checks: native Response substitutes NextResponse.
  if (isolated && request === 'next/server') return { NextResponse: Response };
  if (request.startsWith('@/')) request = path.join(root, 'src', request.slice(2));
  return load.call(this, request, parent, main);
};
function compile(filename) {
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const errors = result.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0, errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  return result.outputText;
}
require.extensions['.ts'] = (m, filename) => m._compile(compile(filename), filename);
let passed = 0;
function pass(label) { passed++; console.log('PASS:', label); }
function setEnv(preferred, fallback, secret) {
  for (const [k, value] of Object.entries({ TURNSTILE_SITE_KEY: preferred, NEXT_PUBLIC_TURNSTILE_SITE_KEY: fallback, TURNSTILE_SECRET_KEY: secret })) {
    if (value === undefined) delete process.env[k]; else process.env[k] = value;
  }
}
async function main() {
  for (const file of files) { compile(path.join(root, file)); pass('syntax: ' + file); }
  setEnv(undefined, undefined, undefined);
  process.env.NODE_ENV = 'production';
  const { readTurnstileSiteKey } = require(path.join(root, files[0]));
  const route = require(path.join(root, files[2]));
  assert.equal(route.dynamic, 'force-dynamic'); assert.equal(route.revalidate, 0); assert.equal(route.runtime, 'nodejs');
  pass('dynamic Node route metadata');
  async function config(expected, status) {
    assert.equal(readTurnstileSiteKey(), expected);
    const r = route.GET();
    assert.equal(r.status, status);
    assert.match(r.headers.get('cache-control'), /\bno-store\b/);
    assert.deepEqual(await r.json(), { siteKey: expected });
  }
  await config(null, 503); pass('no key fails closed');
  setEnv('  runtime-primary-test  ', undefined, 'secret-never-returned');
  await config('runtime-primary-test', 200); pass('key supplied after module load; no secret in JSON');
  setEnv(undefined, '  runtime-fallback-test  ', 'secret-never-returned');
  await config('runtime-fallback-test', 200); pass('legacy fallback at runtime');
  setEnv('runtime-primary-test', 'runtime-fallback-test', 'secret-never-returned');
  await config('runtime-primary-test', 200); pass('preferred variable wins');
  setEnv('  ', 'runtime-fallback-test', 'secret-never-returned');
  await config('runtime-fallback-test', 200); pass('blank preferred key uses fallback');
  setEnv('', '  ', 'secret-never-returned');
  await config(null, 503); pass('blank keys rejected');
  const widget = fs.readFileSync(path.join(root, files[3]), 'utf8');
  assert.ok(widget.includes('fetch("/api/turnstile/config"'));
  assert.doesNotMatch(widget, /process\.env|TURNSTILE_SECRET_KEY|NEXT_PUBLIC_TURNSTILE_SITE_KEY/);
  for (const [name, action] of [['contact-form.tsx', 'contact'], ['quote-form.tsx', 'quote']]) {
    const form = fs.readFileSync(path.join(root, 'src/features/inquiries/components', name), 'utf8');
    assert.ok(form.includes(`<InquiryTurnstile action="${action}"`));
    assert.match(form, /disabled=\{pending \|\| !verificationReady/);
    pass(action + ' uses shared widget and verification gate (source check)');
  }
  if (isolated) { console.log('SKIP: Siteverify regression (real Zod dependency unavailable in isolated mode).'); return; }
  const { verifyTurnstile } = require(path.join(root, files[1]));
  let calls = 0, body = { success: true, hostname: 'dev.usestimating.com', action: 'contact' };
  global.fetch = async (url, init) => {
    calls++;
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    assert.equal(init.method, 'POST'); assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error'); assert.equal(init.body.get('secret'), 'secret-never-returned');
    return Response.json(body);
  };
  const verify = (token = 'synthetic-token', action = 'contact', host = 'dev.usestimating.com') => verifyTurnstile(token, action, host);
  setEnv(undefined, undefined, 'secret-never-returned');
  assert.equal(await verify(), 'missing_configuration'); assert.equal(calls, 0); pass('missing site key rejected before provider call');
  setEnv('runtime-primary-test', undefined, undefined);
  assert.equal(await verify(), 'missing_configuration'); assert.equal(calls, 0); pass('missing secret rejected');
  setEnv('runtime-primary-test', undefined, 'secret-never-returned');
  assert.equal(await verify(''), 'missing_token'); assert.equal(await verify('bad token'), 'invalid_token');
  assert.equal(await verify('x'.repeat(2049)), 'invalid_token'); assert.equal(calls, 0); pass('invalid token rejected');
  assert.equal(await verify(), 'verified'); pass('contact with preferred runtime key');
  setEnv(undefined, 'runtime-fallback-test', 'secret-never-returned');
  body = { ...body, action: 'quote' }; assert.equal(await verify('synthetic-token', 'quote'), 'verified'); pass('quote with fallback runtime key');
  assert.equal(await verify(), 'action_mismatch'); pass('wrong action rejected');
  assert.equal(await verify('synthetic-token', 'quote', 'other.example.com'), 'hostname_mismatch'); pass('wrong hostname rejected');
  body = { success: false, 'error-codes': ['timeout-or-duplicate'] }; assert.equal(await verify(), 'expired_or_duplicate'); pass('expired/duplicate rejected');
  body = { success: false, 'error-codes': ['invalid-input-response'] }; assert.equal(await verify(), 'invalid_token'); pass('provider rejects invalid token');
  body = { success: false, 'error-codes': ['invalid-input-secret'] }; assert.equal(await verify(), 'provider_error'); pass('provider secret error fails closed');
  body = { unexpected: true }; assert.equal(await verify(), 'provider_error'); pass('malformed response fails closed');
  global.fetch = async () => { throw new Error('mock network error'); }; assert.equal(await verify(), 'connectivity_error'); pass('network failure fails closed');
  const before = calls;
  setEnv('1x00000000000000000000AA', undefined, 'secret-never-returned'); assert.equal(await verify(), 'missing_configuration'); assert.equal(calls, before); pass('production dummy keys rejected');
}
main().then(() => console.log(`${passed} checks passed${isolated ? ' (isolated mode)' : ''}`)).catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  Module._load = load; global.fetch = oldFetch;
  if (oldTs) require.extensions['.ts'] = oldTs; else delete require.extensions['.ts'];
  for (const k of envNames) if (oldEnv[k] === undefined) delete process.env[k]; else process.env[k] = oldEnv[k];
});
