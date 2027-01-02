// One release only. No version creation, review submission, distribution or pricing APIs.
import {pathToFileURL} from 'node:url';

const app = '6825120444';
const bundle = 'com.smartelearning.satslegends';
const previous = '101.86.1';
const target = '101.88.1';
const prefix = '/v1/apps/' + app;
const reject = reason => { throw new Error(reason); };
const must = (condition, stage) => { if (!condition) reject(stage); };
const safeId = row => {
  must(typeof row?.id === 'string' && /^[A-Za-z0-9_.=-]{1,256}$/.test(row.id), 'resource');
  must(row.id !== '.' && row.id !== '..', 'resource');
  return row.id;
};
const uuid = row => {
  const value = safeId(row);
  must(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value), 'id');
  return value;
};
const rows = reply => {
  must(Array.isArray(reply.data) && !reply.links?.next, 'pages');
  return reply.data;
};
const prepared = row => {
  const v = row?.attributes;
  return row?.type === 'appStoreVersions' && v?.versionString === '1.0' && v.platform === 'IOS' &&
    (v.appVersionState ?? v.appStoreState) === 'PREPARE_FOR_SUBMISSION' && v.releaseType === 'AFTER_APPROVAL';
};

export async function selectBuild(send) {
  const key = (await send(prefix)).data;
  must(key?.type === 'apps' && key.id === app && key.attributes?.bundleId === bundle, 'identity');
  const versions = rows(await send(prefix + '/appStoreVersions?limit=200')).filter(v =>
    v.attributes?.platform === 'IOS' && v.attributes?.versionString === '1.0');
  must(versions.length === 1 && prepared(versions[0]), 'version');
  const id = uuid(versions[0]);
  const version = '/v1/appStoreVersions/' + id;
  const link = version + '/relationships/build';

  const availability = (await send(prefix + '/appAvailabilityV2')).data;
  const territories = rows(await send('/v2/appAvailabilities/' + safeId(availability) +
    '/territoryAvailabilities?include=territory&limit=200')).filter(t => t.attributes?.available === true);
  must(territories.length === 1 && territories[0].relationships?.territory?.data?.id === 'GBR','territory');
  const groups = rows(await send(prefix + '/subscriptionGroups?limit=200'));
  must(groups.some(g => g.id === '22540959'), 'group');
  const plans = rows(await send('/v1/subscriptionGroups/22540959/subscriptions?limit=200'));
  for (const [number, name, period] of [['6830158618','monthly','ONE_MONTH'], ['6830160702','yearly','ONE_YEAR']]) {
    must(plans.some(p => p.id === number && p.attributes?.productId === bundle + '.matharia.' + name &&
      p.attributes.subscriptionPeriod === period && p.attributes.state === 'READY_TO_SUBMIT'), 'plan');
  }

  const latest = (await send('/v1/builds?filter[app]=' + app + '&sort=-uploadedDate&limit=2')).data;
  must(Array.isArray(latest) && latest[0]?.type === 'builds' && latest[0].attributes?.version === target,'latest');
  const buildId = uuid(latest[0]);
  const detail = await send('/v1/builds/' + buildId + '?include=app,preReleaseVersion');
  const build = detail.data;
  const meta = build?.attributes;
  must(build?.type === 'builds' && build.id === buildId && meta?.version === target &&
    build.relationships?.app?.data?.id === app &&
    detail.included?.some(r => r.type === 'apps' && r.id === app && r.attributes?.bundleId === bundle) &&
    detail.included?.some(r => r.type === 'preReleaseVersions' && !!r.id &&
      r.id === build.relationships?.preReleaseVersion?.data?.id &&
      r.attributes?.platform === 'IOS' && r.attributes.version === '1.0'), 'train');
  must(meta.processingState === 'VALID' && meta.expired === false && meta.usesNonExemptEncryption === false &&
    meta.buildAudienceType === 'APP_STORE_ELIGIBLE' && /^16\.4(?:\.0)?$/.test(meta.minOsVersion), 'eligibility');

  const current = async () => {
    const item = (await send(link)).data;
    must(item?.type === 'builds', 'no-build');
    return uuid(item);
  };
  const old = await current();
  if (old !== buildId) {
    const prior = (await send('/v1/builds/' + old)).data;
    must(prior?.type === 'builds' && prior.id === old && prior.attributes?.version === previous &&
      latest[1]?.id === old, 'prior');
  }
  const checkDraft = async () => {
    const v = (await send(version)).data;
    must(prepared(v) && v.id === id,'state');
    const submissions = rows(await send(prefix + '/reviewSubmissions?filter[platform]=IOS&limit=100'));
    must(submissions.every(s => ['COMPLETE','CANCELED'].includes(s.attributes?.state)), 'submission');
  };
  await checkDraft();
  must(await current() === old, 'concurrent-edit');
  if (old === buildId) return 'already selected';
  // One attempt only. After any ambiguous result read back before taking further action.
  let outcome;
  try { outcome = await send(link, buildId); } catch { outcome = 0; }
  const selected = await current();
  await checkDraft();
  if (selected !== buildId) {
    if ([400,401,403,404,409,422,429].includes(outcome)) reject('apple-' + outcome);
    reject('unconfirmed');
  }
  return outcome === 204 ? 'selected' : 'confirmed by readback';
}

async function run() {
  must(process.env.GITHUB_REPOSITORY === 'SmarteLearningLimitedUK/SATsLegends' &&
    process.env.GITHUB_REF === 'refs/heads/ios/testflight-upload-matharia-qa73-draft-20270102' &&
    process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_RUN_ATTEMPT === '1', 'workflow');
  const { signingConfiguration, connectToken, IOS_APP_ID, IOS_BUNDLE_ID } = await import('./ios-testflight-config.mjs');
  must(IOS_APP_ID === app && IOS_BUNDLE_ID === bundle, 'identity');
  const conf = signingConfiguration(process.env);
  let writes = 0;
  const outcome = await selectBuild(async (path, buildId) => {
    const url = new URL(path, 'https://api.appstoreconnect.apple.com');
    must(url.origin === 'https://api.appstoreconnect.apple.com' &&
      /^\/v[12]\//.test(url.pathname) && !url.username && !url.password, 'endpoint');
    const request = {method:'GET', redirect:'error', signal:AbortSignal.timeout(20000),
      headers:{Authorization:'Bearer ' + connectToken(conf)}};
    if (buildId !== undefined) {
      must(++writes === 1 && /^\/v1\/appStoreVersions\/[0-9a-f-]{36}\/relationships\/build$/i.test(path),'endpoint');
      request.method = 'PATCH';
      request.headers['Content-Type'] = 'application/json';
      request.body = JSON.stringify({data:{type:'builds',id:buildId}});
    }
    const result = await fetch(url, request);
    if (buildId !== undefined) return result.status;
    must(result.ok, 'read-' + result.status);
    return result.json();
  });
  console.log('iOS 1.0 UK draft ' + outcome + ' ' + target + '. After approval. No submission. Writes: ' + writes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(e => {
    const reason = /^(?:resource|id|pages|identity|version|territory|group|plan|latest|train|eligibility|no-build|prior|state|submission|concurrent-edit|apple-\d{3}|unconfirmed|workflow|endpoint|read-\d{3})$/.test(e?.message) ? e.message : 'unexpected';
    console.error('Draft check stopped: ' + reason + '. Verify the draft before trying again.');
    process.exitCode = 1;
  });
}
