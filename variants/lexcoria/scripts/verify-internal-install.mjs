import { setTimeout as wait } from 'node:timers/promises';
import { connectToken, signingConfiguration } from '../../matharia/scripts/ios-testflight-config.mjs';

const origin = 'https://api.appstoreconnect.apple.com';
const appId = '6835860442';
const reviewedComplianceBuild = '101.50.2';
const personalGroup = 'Lexcoria Personal Testing';

async function request(signing, path, { data, method = data ? 'POST' : 'GET', allowMissing = false } = {}) {
  const url = new URL(path, origin);
  if (url.origin !== origin) throw Error('Unexpected App Store Connect API origin.');
  const response = await fetch(url, {
    redirect: 'error',
    method,
    headers: {
      Authorization: 'Bearer ' + connectToken(signing),
      ...(data && { 'Content-Type': 'application/json' }),
    },
    body: data ? JSON.stringify({ data }) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const code = String(payload.errors?.[0]?.code ?? '').replace(/[^A-Z0-9_.-]/gi, '');
    const error = Error('App Store Connect ' + url.pathname + ' returned HTTP ' + response.status + ' ' + code);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

async function list(signing, path) {
  const records = [];
  const visited = new Set();
  while (path) {
    if (visited.has(path)) throw Error('App Store Connect returned a pagination loop.');
    visited.add(path);
    const page = await request(signing, path);
    records.push(...page.data);
    path = page.links?.next;
  }
  return records;
}

async function eligibleGroups(signing, buildId, submitted, requirePersonalGroup) {
  const query = new URLSearchParams({
    'filter[app]': appId,
    'fields[betaGroups]': 'name,isInternalGroup,hasAccessToAllBuilds,publicLinkEnabled',
    limit: '200',
  });
  const groups = (await list(signing, '/v1/betaGroups?' + query))
    .filter(({ attributes }) => attributes.isInternalGroup === true);
  const preferred = groups.filter(({ attributes }) => attributes.name === personalGroup);
  if (preferred.length > 1) throw Error('Multiple internal groups have the personal testing group name.');
  if (requirePersonalGroup && !preferred.length) {
    const available = groups.map(group => group.attributes.name).join(', ') || 'none';
    throw Error('Lexcoria Personal Testing was not listed as an internal group. Internal groups reported by Apple: ' + available);
  }
  const candidates = requirePersonalGroup ? preferred : [...preferred, ...groups.filter(group =>
    group.attributes.name !== personalGroup && group.attributes.hasAccessToAllBuilds === true)];
  const verified = [];
  for (const { id, attributes } of candidates) {
    if (attributes.publicLinkEnabled === true) throw Error('Apple reports a public link on an internal group.');
    const path = '/v1/betaGroups/' + id;
    const testers = await list(signing, path + '/betaTesters?fields[betaTesters]=state&limit=200');
    if (!testers.length) {
      if (requirePersonalGroup) throw Error(personalGroup + ' has no testers in App Store Connect.');
      continue;
    }
    const testerStates = {};
    for (const tester of testers) {
      const state = tester.attributes?.state ?? 'UNREPORTED';
      testerStates[state] = (testerStates[state] ?? 0) + 1;
    }
    const hasAccess = (!requirePersonalGroup && attributes.hasAccessToAllBuilds === true) ||
      (await list(signing, path + '/relationships/builds?limit=200')).some(build => build.id === buildId);
    if (!hasAccess) {
      if (attributes.name === personalGroup && !submitted.has(id)) {
        try {
          await request(signing, '/v1/builds/' + buildId + '/relationships/betaGroups', {
            data: [{ type: 'betaGroups', id }],
          });
        } catch (error) {
          // Concurrent automatic assignment can complete between the read and write.
          if (error.status !== 409 ||
            !(await list(signing, path + '/relationships/builds?limit=200')).some(build => build.id === buildId)) {
            throw error;
          }
        }
        submitted.add(id);
      }
      // Re-read Apple's relationship before reporting access, even following a successful POST.
      if (attributes.name === personalGroup) return [];
      continue;
    }
    if (testers.every(({ attributes: tester }) => ['NOT_INVITED', 'REVOKED'].includes(tester?.state))) {
      if (requirePersonalGroup) throw Error(personalGroup + ' has no testers with an active invitation.');
      continue;
    }
    verified.push({ name: attributes.name, testers: testers.length, testerStates, publicLinkEnabled: false });
  }
  return verified;
}

export async function verifyInternalInstall(build, { resolveCompliance = false, requirePersonalGroup = false } = {}) {
  if (!/^\d+(?:\.\d+){0,2}$/.test(build)) throw Error('A concrete build number is required.');
  if (resolveCompliance && build !== reviewedComplianceBuild) throw Error('Encryption review applies only to build ' + reviewedComplianceBuild);
  const signing = signingConfiguration(process.env);
  const filters = new URLSearchParams({
    'filter[app]': appId,
    'filter[version]': build,
    'fields[builds]': 'version,processingState,buildAudienceType,minOsVersion,expired,expirationDate,usesNonExemptEncryption',
  });
  const deadline = Date.now() + 30 * 60 * 1000;
  const submitted = new Set();
  let complianceSaved = false;
  let lastStatus;
  while (Date.now() < deadline) {
    let status = 'Awaiting the upload in App Store Connect';
    try {
      const matches = await list(signing, '/v1/builds?' + filters);
      if (matches.length > 1) throw Error('Apple returned multiple builds matching the uploaded build.');
      const [record] = matches;
      if (record) {
        const { id, attributes } = record;
        const { processingState, minOsVersion, buildAudienceType, expirationDate } = attributes;
        if (attributes.version !== build || !id) throw Error('Apple returned an unexpected build.');
        if (attributes.expired || Date.parse(expirationDate) <= Date.now()) throw Error('This build has expired.');
        if (['FAILED', 'INVALID'].includes(processingState)) throw Error('Apple processing is ' + processingState);
        status = processingState;
        if (processingState === 'VALID') {
          if (buildAudienceType !== 'INTERNAL_ONLY') throw Error('Apple did not report TestFlight Internal Only.');
          const beta = await request(signing, '/v1/builds/' + id + '/buildBetaDetail', { allowMissing: true });
          const internalState = beta?.data?.attributes?.internalBuildState;
          status = internalState ?? 'Waiting for TestFlight details';
          if (internalState === 'MISSING_EXPORT_COMPLIANCE') {
            if (!resolveCompliance || attributes.usesNonExemptEncryption === true) {
              throw Error('Apple reports ' + internalState + ' for build ' + build);
            }
            // This build uses HTTPS and WebKit authentication primitives. The
            // package has no independent non-exempt encryption implementation.
            if (attributes.usesNonExemptEncryption == null && !complianceSaved) {
              await request(signing, '/v1/builds/' + id, {
                method: 'PATCH',
                data: { type: 'builds', id, attributes: { usesNonExemptEncryption: false } },
              });
              complianceSaved = true;
              console.log('Saved the reviewed encryption exemption for Lexcoria ' + build);
            }
          }
          if (['EXPIRED', 'PROCESSING_EXCEPTION'].includes(internalState)) {
            throw Error('Apple reports ' + internalState + ' for build ' + build);
          }
          if (['READY_FOR_BETA_TESTING', 'IN_BETA_TESTING'].includes(internalState)) {
            const groups = await eligibleGroups(signing, id, submitted, requirePersonalGroup);
            if (internalState === 'IN_BETA_TESTING' && groups.length) {
              const result = { build, buildId: id, processingState, buildAudienceType, internalState,
                minOsVersion, expirationDate, groups };
              console.log('Verified internal TestFlight availability ' + JSON.stringify(result));
              return result;
            }
            if (!groups.length) status += ' — awaiting an internal group with testers and build access';
          }
        }
      }
    } catch (error) {
      const transient = error.name === 'TimeoutError' || error.cause?.code ||
        error.status === 429 || (error.status >= 500 && error.status < 600);
      if (!transient) throw error;
      status = 'Retrying Apple verification after ' + (error.status ?? error.name);
    }
    if (status !== lastStatus) console.log('Lexcoria ' + build + ' — ' + status);
    lastStatus = status;
    await wait(Math.min(15000, Math.max(0, deadline - Date.now())));
  }
  throw Error('Internal install eligibility was not confirmed for ' + build + '. Last state: ' + lastStatus);
}
