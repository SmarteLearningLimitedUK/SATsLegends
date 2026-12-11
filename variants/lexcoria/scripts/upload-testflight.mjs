import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { signingConfiguration, connectToken, nextBuild, exportOptions } from '../../matharia/scripts/ios-testflight-config.mjs';
import { verifyInternalInstall } from './verify-internal-install.mjs';

const bundleId = 'com.smartelearning.lexcoria';
const appId = '6835860442';
const version = '1.0';
if (process.env.LEXCORIA_INTERNAL_ONLY !== 'true') throw Error('Lexcoria requires a TestFlight Internal Only export.');
const project = resolve(process.argv[2], 'native/ios/App/App.xcodeproj');
const minimumOS = '16.4';
const signing = signingConfiguration(process.env);
const run = (command, args, capture = false) => {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (result.status !== 0) throw result.error ?? Error(command + ' exited with status ' + result.status);
  return result.stdout?.trim();
};
async function readApple(path) {
  const url = new URL(path, 'https://api.appstoreconnect.apple.com');
  if (url.origin !== 'https://api.appstoreconnect.apple.com') throw Error('Unexpected Apple API endpoint.');
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + connectToken(signing) },
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw Error('App Store Connect returned HTTP ' + response.status);
  return response.json();
}

const { data: app } = await readApple('/v1/apps/' + appId + '?fields[apps]=bundleId,name');
if (app?.id !== appId || app.attributes?.bundleId !== bundleId) {
  throw Error('The Apple app record does not match the Lexcoria upload target.');
}
const builds = [];
let endpoint = '/v1/builds?filter[app]=' + app.id + '&limit=200';
while (endpoint) {
  const page = await readApple(endpoint);
  builds.push(...page.data.map(build => build.attributes.version));
  endpoint = page.links?.next;
}
const build = nextBuild(builds, process.env.GITHUB_RUN_NUMBER, process.env.GITHUB_RUN_ATTEMPT);
const work = mkdtempSync(join(tmpdir(), 'lexcoria-signing-'));
try {
  const key = join(work, 'AuthKey_' + signing.keyId + '.p8');
  const options = join(work, 'ExportOptions.plist');
  const archive = join(work, 'Lexcoria.xcarchive');
  writeFileSync(key, signing.privateKey, { mode: 0o600 });
  writeFileSync(options, exportOptions(signing, { internalOnly: true }), { mode: 0o600 });
  const auth = ['-allowProvisioningUpdates', '-authenticationKeyPath', key, '-authenticationKeyID', signing.keyId, '-authenticationKeyIssuerID', signing.issuer];
  console.log('Archiving Lexcoria ' + version + ' (' + build + ') for Apple app ' + app.id);
  run('xcodebuild', ['-project', project, '-scheme', 'App', '-configuration', 'Release',
    '-destination', 'generic/platform=iOS', '-archivePath', archive, ...auth,
    'DEVELOPMENT_TEAM=' + signing.teamId, 'CODE_SIGN_STYLE=Automatic', 'CODE_SIGNING_ALLOWED=NO',
    'CURRENT_PROJECT_VERSION=' + build, 'MARKETING_VERSION=' + version, 'archive']);
  const info = join(archive, 'Products/Applications/App.app/Info.plist');
  for (const [name, expected] of [['CFBundleIdentifier', bundleId], ['CFBundleShortVersionString', version], ['CFBundleVersion', build], ['MinimumOSVersion', minimumOS]]) {
    if (run('plutil', ['-extract', name, 'raw', '-o', '-', info], true) !== expected) throw Error('Archive ' + name + ' mismatch.');
  }
  const sdk = run('plutil', ['-extract', 'DTSDKName', 'raw', '-o', '-', info], true);
  if (Number(sdk.match(/^iphoneos(\d+)\./)?.[1] ?? 0) < 27) throw Error('Archive requires iOS SDK 27 or newer.');
  const executable = run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', info], true);
  if (!/^[\w.-]+$/.test(executable) || ['.', '..'].includes(executable)) throw Error('Invalid application executable name.');
  const binary = join(archive, 'Products/Applications/App.app', executable);
  const loadCommands = run('xcrun', ['vtool', '-show-build', binary], true);
  const slices = loadCommands.split(/^\s*Load command \d+\s*$/m).filter(command => /^\s*cmd\s+LC_BUILD_VERSION\s*$/m.test(command));
  if (!slices.length || /^\s*cmd\s+LC_VERSION_MIN_\w+\s*$/m.test(loadCommands)) throw Error('Missing executable build version.');
  for (const slice of slices) {
    const binarySdk = slice.match(/^\s*sdk\s+(\d+)(?:\.\d+){0,2}\s*$/m);
    if (!/^\s*platform\s+(IOS|2)\s*$/im.test(slice) || !/^\s*minos\s+16\.4(?:\.0)?\s*$/m.test(slice) ||
        !binarySdk || Number(binarySdk[1]) < 27) throw Error('Unexpected iOS platform, deployment target or SDK in the archive executable.');
  }
  console.log('Archive verified with ' + sdk + ' and minimum iOS ' + minimumOS + '.');
  run('xcodebuild', ['-exportArchive', '-archivePath', archive, '-exportPath', join(work, 'export'),
    '-exportOptionsPlist', options, ...auth]);
  console.log('Upload accepted for ' + bundleId + ' ' + version + ' (' + build + ').');
} finally {
  rmSync(work, { recursive: true, force: true });
}

await verifyInternalInstall(build);
