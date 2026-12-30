// Pre-flight check of the hub and every registered spoke: is the hub's
// GitHub token valid, does each tenant's credential resolve, and can each
// spoke's repo be read. The hub pulls from its spokes, so a spoke needs no
// workflow or secret of its own, and none is looked for.
//
// Run by hand, with no schedule (see doctor.yml): when adding a spoke,
// rotating a credential or troubleshooting.
//
// Each spoke is checked with its own tenant's credential, through
// octokitFactory. Only checkGlobalGithubToken uses the hub's own token.
//
// Usage: node scripts/doctor.js

import { Octokit } from '@octokit/rest';
import { loadSpokesRegistry, loadTenantsRegistry, resolveTenantIdForSpoke, findTenant, resolveSecretRef } from '../lib/secrets.js';

// This exact repo's own GLOBAL_GITHUB_TOKEN, readable at Actions runtime -
// a 401 here is precisely this session's own confirmed incident.
//
// `GET /rate_limit` itself doesn't require authentication at all - it
// happily returns 200 for a fully unauthenticated request too. Found this
// the hard way running the real CLI locally: an empty token still reported
// "valid" here, since the endpoint's own 200 doesn't distinguish "no token"
// from "a real, working one." `token` is checked directly, before ever
// calling the API, for exactly the same reason the AI key check below
// short-circuits on empty rather than trusting a response code that can't
// tell the two states apart.
async function checkGlobalGithubToken(octokit, token) {
  if (!token) return { label: 'GLOBAL_GITHUB_TOKEN', ok: false, detail: 'not configured' };
  try {
    await octokit.request('GET /rate_limit');
    return { label: 'GLOBAL_GITHUB_TOKEN', ok: true, detail: 'valid' };
  } catch (e) {
    const status = e && e.status;
    return {
      label: 'GLOBAL_GITHUB_TOKEN',
      ok: false,
      detail: status === 401 ? 'invalid or expired (401)' : `unexpected error (${e.message})`
    };
  }
}

// Same URL-join convention as the real AI call in autonomous_agent.js
// (`${aiBaseUrl}/chat/completions`) - listing models is the standard,
// low-cost way to validate an OpenAI-compatible key without spending
// completion tokens. No key is fine: only a hub that calls a model directly
// has one, and ours queues its prompts for a Workspace Flow.
async function checkAiKey(fetchImpl, aiBaseUrl, aiApiKey) {
  if (!aiApiKey) return { label: 'AI_API_KEY', ok: true, detail: 'not configured (only a hub that calls a model directly needs one)' };
  if (!aiBaseUrl) return { label: 'AI_API_KEY', ok: false, detail: 'AI_BASE_URL not configured' };
  try {
    const res = await fetchImpl(`${aiBaseUrl}/models`, { headers: { Authorization: `Bearer ${aiApiKey}` } });
    if (res.ok) return { label: 'AI_API_KEY', ok: true, detail: 'valid' };
    return { label: 'AI_API_KEY', ok: false, detail: `invalid or unauthorized (${res.status})` };
  } catch (e) {
    return { label: 'AI_API_KEY', ok: false, detail: `unexpected error (${e.message})` };
  }
}

async function checkSpokeRepoReachable(octokit, spoke) {
  const label = `${spoke.owner}/${spoke.repo}: repo reachable`;
  try {
    await octokit.repos.get({ owner: spoke.owner, repo: spoke.repo });
    return { label, ok: true, detail: 'reachable' };
  } catch (e) {
    return { label, ok: false, detail: `not reachable (${e.message})` };
  }
}

// Catches exactly the class of bug this whole file exists to catch, now
// for the credential model itself: a bad App ID, a revoked/uninstalled
// GitHub App installation, a malformed private key, or a plain typo in a
// tenant's githubCredentialRef, surfaced before it accumulates into a
// silent, live failure the next time that tenant's spoke is actually
// served. Only checks tenants that would actually be served today
// (status !== 'active' is a deliberate, separate suspension, not a
// misconfiguration - excluded here so a doctor run on a suspended tenant
// doesn't cry wolf about a credential nobody expects to work right now).
async function checkTenantCredentialResolves(tenant) {
  const label = `tenant '${tenant.tenantId}': githubCredentialRef resolves`;
  const ref = tenant.githubCredentialRef;
  if (!ref || typeof ref !== 'string') {
    return { label, ok: false, detail: 'no githubCredentialRef configured' };
  }
  const token = await resolveSecretRef(ref);
  if (token) return { label, ok: true, detail: `resolves (${ref})` };
  return { label, ok: false, detail: `does not resolve to a working credential (${ref}) - check for a revoked/uninstalled GitHub App installation, an unset env var, or a typo` };
}

// Core check, testable without any real network access. Returns a plain
// result object rather than exiting - only the CLI wrapper below does
// that, matching processRequest/buildFullReport/pruneAllSpokes's existing
// testable-core/thin-CLI-shell split.
//
// `octokit` here checks the HUB's own token (GLOBAL_GITHUB_TOKEN) directly -
// that's the whole point of checkGlobalGithubToken. `octokitFactory(token)`
// is used per-spoke instead, resolving each spoke's OWN tenant credential
// (decision #1) rather than reusing the hub's token for every spoke's
// checks - falls back to `octokit` itself when octokitFactory isn't
// supplied, so existing single-tenant callers/tests keep working unchanged.
export async function runDoctor(octokit, { fetchImpl = fetch, env = process.env, octokitFactory, spokesOverride, tenantsOverride } = {}) {
  const checks = [];
  checks.push(await checkGlobalGithubToken(octokit, env.GLOBAL_GITHUB_TOKEN));
  checks.push(await checkAiKey(fetchImpl, env.AI_BASE_URL, env.AI_API_KEY));

  const spokes = spokesOverride || loadSpokesRegistry();
  const tenants = tenantsOverride || loadTenantsRegistry();

  for (const tenant of tenants) {
    if (tenant && tenant.status && tenant.status !== 'active') continue;
    checks.push(await checkTenantCredentialResolves(tenant));
  }

  // Read-only diagnostic tool, not request-serving credential resolution -
  // best-effort-with-some-token is the right behavior here, unlike the
  // hard-skip rule in
  // api/autonomous_agent.js/api/recursive_learning.js.
  const resolveOctokitForSpoke = async (spoke) => {
    if (!octokitFactory) return octokit;
    const tenantId = resolveTenantIdForSpoke(spoke.owner, spoke.repo, spokes);
    const tenant = findTenant(tenantId, tenants);
    const resolved = tenant ? await resolveSecretRef(tenant.githubCredentialRef) : null;
    const token = resolved || env.GLOBAL_GITHUB_TOKEN;
    return octokitFactory(token);
  };

  for (const spoke of spokes) {
    const spokeOctokit = await resolveOctokitForSpoke(spoke);
    checks.push(await checkSpokeRepoReachable(spokeOctokit, spoke));
  }

  return { checks, allOk: checks.every((c) => c.ok) };
}

export function renderReport(result) {
  const lines = ['Mothership pre-flight doctor check', ''];
  for (const c of result.checks) {
    lines.push(`${c.ok ? '✓' : '✗'} ${c.label}: ${c.detail}`);
  }
  lines.push('');
  lines.push(result.allOk ? 'All checks passed.' : 'One or more checks failed - see above.');
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const octokit = new Octokit({ auth: process.env.GLOBAL_GITHUB_TOKEN });
  const octokitFactory = (token) => new Octokit({ auth: token });

  runDoctor(octokit, { fetchImpl: fetch, octokitFactory })
    .then((result) => {
      console.log(renderReport(result));
      if (!result.allOk) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
