"""Instrument only an extracted, unsigned simulator copy; never the release project."""
import argparse
import json
from pathlib import Path
import xml.etree.ElementTree as ET

parser = argparse.ArgumentParser()
parser.add_argument('candidate', type=Path)
parser.add_argument('--scope', choices=['smoke', 'games', 'all-tiers', 'rotation'], default='games')
parser.add_argument('--gameplay-access-fixture', action='store_true')
parser.add_argument('--canary', action='store_true')
parser.add_argument('--coordinate-journey', action='store_true')
args = parser.parse_args()
templates = Path(__file__).resolve().parent
root = args.candidate.resolve()
assert (root / 'MATHARIA-CANDIDATE.json').is_file(), 'Only instrument an extracted candidate.'
project = root / 'variants/matharia/native/ios/App'
pbx_path = project / 'App.xcodeproj/project.pbxproj'
pbx = pbx_path.read_text()
assert 'MathariaUITests' not in pbx, 'Test project already prepared.'
tests = project / 'MathariaUITests'
tests.mkdir()

catalogue = json.loads((templates / 'catalogue.json').read_text())
if args.scope == 'rotation':
    selected = [x for x in catalogue if x['key'] == 'number_line_ninja' and x['practice']][:1]
elif args.scope == 'smoke':
    selected = [x for x in catalogue if x['key'] in ['number_line_ninja', 'prime_pop', 'angle_arena'] and x['tier'] == 1 and not x['practice']]
else:
    selected = [x for x in catalogue if not x['practice'] and (args.scope == 'all-tiers' or x.get('tier') in [1, 5] or x['boss'])]
assert selected, 'No catalogue cases selected.'
source_name = 'MathariaRotationPromptTests.swift' if args.scope == 'rotation' else 'MathariaUITests.swift'
source = (templates / source_name).read_text()
if args.canary:
    assert args.gameplay_access_fixture
    source = source.replace('func inspectReadinessScreens()', 'func testReadinessScreens()')
if args.coordinate_journey:
    assert args.gameplay_access_fixture and not args.canary
    assert 'func inspectCoordinateJourney()' in source
    source = source.replace('func inspectCoordinateJourney()', 'func testCoordinateJourney()')
if args.gameplay_access_fixture:
    assert args.scope == 'smoke', 'The isolated access fixture is for gameplay smoke tests only.'
    marker = 'private let useGameplayAccessFixture = false'
    assert source.count(marker) == 1
    source = source.replace(marker, 'private let useGameplayAccessFixture = true')
    plugin = project / 'App/MathariaServicesPlugin.swift'
    baseline = plugin.read_text()
    marker = '@objc func status(_ call: CAPPluginCall) {'
    assert baseline.count(marker) == 1
    # Only the transient debug simulator project receives this status response.
    # The candidate ZIP, parent-auth code and normal account paths stay intact.
    status_fixture = """
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--matharia-native-ui-test"),
           let access = ProcessInfo.processInfo.environment["MATHARIA_QA_ACCESS"],
           ["locked", "unlocked"].contains(access) {
            MathariaQATrace.record("native status " + access)
            call.resolve(["active": access == "unlocked", "configured": true, "plans": [],
                          "expiresAt": Date().addingTimeInterval(3600).timeIntervalSince1970 * 1000])
            return
        }
        #endif
"""
    plugin.write_text(baseline.replace(marker, marker + status_fixture))
if args.scope == 'rotation':
    source = source.replace('"ROTATION_GAME_ROUTE"', json.dumps(selected[0]['route']))
methods = '\n'.join(f'    func testGame_{i:03d}_{x["key"]}() throws {{ try exercise(route: "{x["route"]}", title: {json.dumps(x["title"], ensure_ascii=False)}, orientation: "{x["orientation"]}") }}' for i, x in enumerate(selected))
if args.scope not in ['smoke', 'rotation']:
    calm = [('breathing_bloom', 'Breath Bloom', 'portrait'), ('peaceful_pond', 'Peaceful Pond', 'landscape'),
            ('candle_calm', 'Lantern Camp', 'portrait'), ('constellation_connect', 'Star Path', 'portrait'),
            ('leaf_drift', 'Leaf Drift', 'portrait'), ('thought_sort', 'Thought Release', 'portrait')]
    methods += '\n' + '\n'.join(f'    func testCalm_{key}() {{ exerciseCalm(title: "{title}", orientation: "{orientation}") }}' for key, title, orientation in calm)
(tests / 'MathariaUITests.swift').write_text(source.replace('// GENERATED_GAME_TESTS', methods))
(root / 'selected-native-cases.json').write_text(json.dumps(selected, indent=2))

# A local Xcode StoreKit environment, never an App Store transaction or entitlement bypass.
products = json.loads((root / 'variants/matharia/release/subscriptions.json').read_text())
store = {'identifier': 'MathariaSimulatorOnly', 'nonRenewingSubscriptions': [], 'products': [],
    'settings': {'_applicationInternalID': products['appId'], '_developerTeamID': 'D8L3PZ8Y72',
                 '_failTransactionsEnabled': False, '_locale': 'en_GB', '_storefront': 'GBR'},
    'subscriptionGroups': [{'id': 'MathariaLocalGroup', 'name': 'Matharia Full Access', 'localizations': [],
        'subscriptions': [{'adHocOffers': [], 'codeOffers': [], 'displayPrice': p['approvedBasePrice'],
            'familyShareable': False, 'groupNumber': 1, 'internalID': p['appleId'], 'introductoryOffer': None,
            'localizations': [{'description': 'Local simulator testing only', 'displayName': 'Full access', 'locale': 'en_GB'}],
            'productID': p['id'], 'recurringSubscriptionPeriod': 'P1M' if p['period'] == 'ONE_MONTH' else 'P1Y',
            'referenceName': p['period'], 'subscriptionGroupID': 'MathariaLocalGroup', 'type': 'RecurringSubscription'}
            for p in products['products']]}], 'version': {'major': 3, 'minor': 0}}
(tests / 'Matharia.storekit').write_text(json.dumps(store, indent=2))

# Fixture only supplies an isolated local learner and initial route. The real native
# StoreKit plugin still decides access. This code never enters a production archive.
scene = project / 'App/SceneDelegate.swift'
swift = scene.read_text()
anchor = 'bridge?.registerPluginInstance(MathariaServicesPlugin())'
assert swift.count(anchor) == 1
fixture = '''
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("--matharia-native-ui-test"),
           let route = ProcessInfo.processInfo.environment["MATHARIA_QA_ROUTE"],
           route.range(of: "^/(play|wellbeing|island/[0-9]+|game/[0-9]+/[0-9]+)$", options: .regularExpression) != nil,
           let data = try? JSONSerialization.data(withJSONObject: [route]),
           let routeJSON = String(data: data, encoding: .utf8) {
            let script = """
            if(location.protocol==='capacitor:'){
              if(!localStorage.getItem('matharia-ios-player-v1'))localStorage.setItem('matharia-ios-player-v1',JSON.stringify({playerName:'Simulator QA',avatarId:'barratt',level:100,xp:0,unlockedIslands:[1,2,3,4,5,6,7,8]}));
              localStorage.setItem('sats_mastery_muted','true');
              localStorage.setItem('sats_mastery_music_enabled','false');
              history.replaceState(null,'',\\(routeJSON)[0]);
            }
            """
            webView?.configuration.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        #endif
'''
if args.scope == 'rotation' or args.gameplay_access_fixture:
    fixture = fixture.replace('let script = """', 'webView?.configuration.userContentController.add(MathariaQATrace(), name: "mathariaQaTrace")\n            let script = """')
    trace_js = """
              const trace=(event,target)=>{try{window.webkit.messageHandlers.mathariaQaTrace.postMessage(JSON.stringify({event,target,path:location.pathname,width:innerWidth,height:innerHeight,inert:document.getElementById('root')?.inert,guard:document.querySelector('[data-gameplay-orientation-gate]')?.getAttribute('data-required-orientation')}));}catch{}};
              for(const type of ['pointerdown','pointerup','pointercancel','click'])document.addEventListener(type,event=>{const node=event.target instanceof Element?event.target:null;const target=(node?.closest('button')?.textContent||node?.tagName||'unknown').slice(0,80);trace(type,target);if(type==='click')setTimeout(()=>trace('after click',target),300);},true);
    """
    if args.gameplay_access_fixture:
        # Real supported-practice settings on the synthetic, local learner.
        # Slow accessibility snapshots must not consume the learner's lives or time.
        fixture = fixture.replace("localStorage.setItem('sats_mastery_muted','true');", """
              localStorage.setItem('matharia-ios-learning-support-v1',JSON.stringify({version:1,enabled:true,
                selected:{noTimeLimit:true,relaxedPractice:true}}));
              localStorage.setItem('sats_mastery_muted','true');""")
        anchor_route = "history.replaceState(null,'',\\(routeJSON)[0]);"
        assert fixture.count(anchor_route) == 1
        fixture = fixture.replace(anchor_route, """
              const target=\\(routeJSON)[0];readScreen('document start',target);
              if(target!=='/play'){
                let delivered=false;
                const navigate=()=>{
                  if(delivered||!document.querySelector('#root button'))return;
                  delivered=true;observer.disconnect();setTimeout(()=>{
                    history.pushState({idx:(history.state?.idx??0)+1},'',target);
                    window.dispatchEvent(new PopStateEvent('popstate',{state:history.state}));
                    readScreen('requested route',target);
                  },0);
                };
                const observer=new MutationObserver(navigate);
                observer.observe(document,{childList:true,subtree:true});navigate();
              }
        """.rstrip())
        fixture = fixture.replace('let script = """', 'MathariaQATrace.record("native launch " + route)\n            let script = """')
        fixture = fixture.replace('let script = """', '''
            for delay in [8.0, 40.0, 85.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard let view = self?.webView else { return }
                    let visible = view.window?.isKeyWindow ?? false
                    MathariaQATrace.record("native web " + (view.url?.path ?? "nil") + " key=" + String(visible) + " loading=" + String(view.isLoading) + " progress=" + String(view.estimatedProgress))
                    view.evaluateJavaScript("[location.protocol,location.pathname,document.readyState,document.body?.innerText?.slice(0,120)].join('|')") { value, error in
                        MathariaQATrace.record("native eval " + (error?.localizedDescription ?? String(describing: value)))
                    }
                }
            }
            let script = """''')
        # Optional anchors support previous posture logic and the new candidate.
        def swift_trace(marker, expression):
            global swift
            if marker in swift:
                swift = swift.replace(marker, '#if DEBUG && targetEnvironment(simulator)\n        MathariaQATrace.record(' + expression + ')\n        #endif\n        ' + marker)
        swift_trace('allowsLandscape = orientation == "landscape"', '"native screen request " + orientation + " pose=" + String(UIDevice.current.orientation.rawValue)')
        swift_trace('let target: UIInterfaceOrientation', '"native orientation current=" + String(current.rawValue) + " pose=" + String(UIDevice.current.orientation.rawValue) + " landscapeAllowed=" + String(allowsLandscape) + " handoff=" + String(handingOffToSystem)')
        swift_trace('guard current != target else { return }', '"native orientation target=" + String(target.rawValue) + " current=" + String(current.rawValue)')
        swift_trace('NSLog("Matharia: screen orientation request could not resize the window")', '"native orientation request rejected"')
        trace_js = """
              const describeControl=s=>{
                const el=document.querySelector(s);if(!el)return null;
                const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,top=document.elementFromPoint(x,y);
                const scroll=el.closest('.mission-options-scroll');
                return {rect:[r.left,r.top,r.width,r.height],disabled:el.disabled,hit:el.contains(top),top:top?.className?.toString(),scroll:scroll&&[scroll.scrollTop,scroll.clientHeight,scroll.scrollHeight]};
              };
              const readScreen=(event,detail='')=>window.webkit.messageHandlers.mathariaQaTrace.postMessage(JSON.stringify({event,play:describeControl('.mission-play-level'),webMs:Math.round(performance.now()),path:location.pathname,detail,protocol:location.protocol,width:innerWidth,height:innerHeight,bodyClass:document.body?.className,inert:document.querySelector('[inert]')?.className,ready:document.readyState,rootChildren:document.getElementById('root')?.childElementCount,stage:document.querySelector('.app-viewport')?.className,text:document.body?.innerText.slice(0,380),buttons:[...document.querySelectorAll('button')].slice(0,12).map(x=>x.getAttribute('aria-label')||x.textContent?.slice(0,40))}));
              window.addEventListener('error',e=>readScreen('error',e.message||e.target?.src||e.target?.href||e.target?.tagName||''),true);
              window.addEventListener('vite:preloadError',e=>readScreen('preload error',String(e.payload?.message||e.payload||'')));
              const originalError=console.error.bind(console);console.error=(...args)=>{readScreen('console error',args.map(a=>String(a?.message||a)).join(' ').slice(0,500));originalError(...args)};
              window.addEventListener('unhandledrejection',e=>readScreen('rejected',String(e.reason?.message||e.reason).slice(0,250)));
              document.addEventListener('click',event=>{
                const button=event.target?.closest?.('button');
                if(button)setTimeout(()=>readScreen('after tap',button.getAttribute('aria-label')||button.textContent?.trim().slice(0,45)),400);
              },true);
              for(const milliseconds of [1200,5500,12000,30000,60000])setTimeout(()=>readScreen('screen'),milliseconds);
        """
        if args.coordinate_journey:
            trace_js = trace_js.rstrip() + """
              let previousState='';
              const sampleControls=()=>{
                if(!document.body)return;
                const controls=Array.from(document.querySelectorAll('button,summary')).map(el=>{
                  const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
                  if(r.width<=0||r.height<=0||x<0||y<0||x>=innerWidth||y>=innerHeight)return null;
                  const hit=document.elementFromPoint(x,y);
                  return {label:(el.getAttribute('aria-label')||el.innerText||'').trim(),x:x/innerWidth,y:y/innerHeight,
                    enabled:!el.disabled&&!el.closest('[inert]'),hit:el.contains(hit)&&getComputedStyle(el).visibility==='visible'};
                }).filter(Boolean);
                const el=document.querySelector('.sats-independent-pad[role=dialog] input[readonly][inputmode=none]');
                const snapshot={route:location.pathname,width:innerWidth,height:innerHeight,
                  prompt:document.querySelector('[data-game-question]')?.innerText||'',
                  counter:document.querySelector('.lava-safe-counter')?.innerText?.trim()||'',
                  body:document.body.innerText.trim().slice(0,1200),fieldValue:el?.value??null,
                  level1Label:document.querySelector('[data-level-difficulty="1"]')?.getAttribute('aria-label')||'',
                  gameKey:document.querySelector('[data-game-key]')?.getAttribute('data-game-key')||'',controls};
                const serialized=JSON.stringify(snapshot);
                if(serialized===previousState)return;
                previousState=serialized;
                window.webkit.messageHandlers.mathariaQaTrace.postMessage('coordinate-state:'+JSON.stringify({...snapshot,uptimeMs:Math.round(performance.now())}));
              };
              setInterval(sampleControls,150);
            """
    first_mark = "window.webkit.messageHandlers.mathariaQaTrace.postMessage('web document '+location.protocol+location.pathname);" if args.gameplay_access_fixture else ""
    fixture = fixture.replace("if(location.protocol==='capacitor:'){", first_mark + "\n            if(location.protocol==='capacitor:'){" + trace_js.rstrip() + "\n")
    swift += """
#if DEBUG && targetEnvironment(simulator)
final class MathariaQATrace: NSObject, WKScriptMessageHandler {
    static func record(_ text: String) {
        let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("matharia-simulator-trace.log")
        if !FileManager.default.fileExists(atPath: file.path) { FileManager.default.createFile(atPath: file.path, contents: nil) }
        guard let handle = try? FileHandle(forWritingTo: file) else { return }
        handle.seekToEndOfFile()
        handle.write(Data((text + "\\n").utf8))
        handle.closeFile()
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        Self.record(String(describing: message.body))
        NSLog("Matharia QA: %@", String(describing: message.body))
    }
}
#endif
"""
embedded = fixture.split('let script = """\n', 1)[1].split('"""', 1)[0].splitlines()
closing_indent = embedded.pop()
assert closing_indent and not closing_indent.strip()
assert all(not line or line.startswith(closing_indent) for line in embedded), 'Invalid indentation in Swift fixture string.'
scene.write_text(swift.replace(anchor, anchor + fixture))
if args.coordinate_journey:
    monitored = scene.read_text()
    marker = 'Self.record(String(describing: message.body))'
    coordinate_store = '''
        if let text = message.body as? String, text.hasPrefix("coordinate-state:") {
            let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("matharia-coordinate-state.json")
            try? Data(text.dropFirst("coordinate-state:".count).utf8).write(to: file, options: .atomic)
            return
        }
        '''
    assert monitored.count(marker) == 1
    scene.write_text(monitored.replace(marker, coordinate_store + marker))

def uid(n):
    return f'B46A1105{n:016X}'

def section(kind, entries):
    global pbx
    marker = f'/* End {kind} section */'
    text = '\n'.join(f'\t\t{uid(n)} = {{ {body} }};' for n, body in entries) + '\n'
    if marker in pbx:
        pbx = pbx.replace(marker, text + marker)
    else:
        pbx = pbx.replace('\tobjects = {', '\tobjects = {\n' + text, 1)

section('PBXBuildFile', [(1, f'isa = PBXBuildFile; fileRef = {uid(2)};'), (3, f'isa = PBXBuildFile; fileRef = {uid(4)};'), (5, f'isa = PBXBuildFile; fileRef = {uid(4)};')])
section('PBXFileReference', [(2, 'isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = MathariaUITests.swift; sourceTree = "<group>";'),
    (4, 'isa = PBXFileReference; lastKnownFileType = text; path = Matharia.storekit; sourceTree = "<group>";'),
    (6, 'isa = PBXFileReference; explicitFileType = wrapper.cfbundle; path = MathariaUITests.xctest; sourceTree = BUILT_PRODUCTS_DIR;')])
section('PBXGroup', [(7, f'isa = PBXGroup; children = ({uid(2)}, {uid(4)},); path = MathariaUITests; sourceTree = "<group>";')])
pbx = pbx.replace('504EC3051FED79650016851F /* Products */,', f'504EC3051FED79650016851F /* Products */,\n\t\t\t\t{uid(7)},', 1)
pbx = pbx.replace('504EC3041FED79650016851F /* App.app */,', f'504EC3041FED79650016851F /* App.app */,\n\t\t\t\t{uid(6)},', 1)
section('PBXSourcesBuildPhase', [(8, f'isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ({uid(1)},); runOnlyForDeploymentPostprocessing = 0;')])
section('PBXResourcesBuildPhase', [(9, f'isa = PBXResourcesBuildPhase; buildActionMask = 2147483647; files = ({uid(3)},); runOnlyForDeploymentPostprocessing = 0;')])
pbx = pbx.replace('B46A11040000000000000001 /* PrivacyInfo.xcprivacy in Resources */,', f'B46A11040000000000000001 /* PrivacyInfo.xcprivacy in Resources */,\n\t\t\t\t{uid(5)},', 1)
section('PBXFrameworksBuildPhase', [(10, 'isa = PBXFrameworksBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0;')])
section('PBXContainerItemProxy', [(11, 'isa = PBXContainerItemProxy; containerPortal = 504EC2FC1FED79650016851F; proxyType = 1; remoteGlobalIDString = 504EC3031FED79650016851F; remoteInfo = App;')])
section('PBXTargetDependency', [(12, f'isa = PBXTargetDependency; target = 504EC3031FED79650016851F; targetProxy = {uid(11)};')])
settings = 'CODE_SIGNING_ALLOWED = YES; CODE_SIGN_IDENTITY = "-"; CODE_SIGN_STYLE = Manual; GENERATE_INFOPLIST_FILE = YES; IPHONEOS_DEPLOYMENT_TARGET = 16.4; PRODUCT_BUNDLE_IDENTIFIER = com.smartelearning.satslegends.uitests; PRODUCT_NAME = "$(TARGET_NAME)"; SWIFT_VERSION = 5.0; TARGETED_DEVICE_FAMILY = "1,2"; TEST_TARGET_NAME = App; LD_RUNPATH_SEARCH_PATHS = ("$(inherited)", "@executable_path/Frameworks", "@loader_path/Frameworks",);'
section('XCBuildConfiguration', [(13, f'isa = XCBuildConfiguration; buildSettings = {{ {settings} }}; name = Debug;'), (14, f'isa = XCBuildConfiguration; buildSettings = {{ {settings} }}; name = Release;')])
section('XCConfigurationList', [(15, f'isa = XCConfigurationList; buildConfigurations = ({uid(13)}, {uid(14)},); defaultConfigurationIsVisible = 0; defaultConfigurationName = Debug;')])
section('PBXNativeTarget', [(16, f'isa = PBXNativeTarget; buildConfigurationList = {uid(15)}; buildPhases = ({uid(8)}, {uid(10)}, {uid(9)},); buildRules = (); dependencies = ({uid(12)},); name = MathariaUITests; productName = MathariaUITests; productReference = {uid(6)}; productType = "com.apple.product-type.bundle.ui-testing";')])
pbx = pbx.replace('targets = (\n\t\t\t\t504EC3031FED79650016851F /* App */,', f'targets = (\n\t\t\t\t504EC3031FED79650016851F /* App */,\n\t\t\t\t{uid(16)},', 1)
pbx = pbx.replace('TargetAttributes = {', f'TargetAttributes = {{\n\t\t\t\t\t{uid(16)} = {{CreatedOnToolsVersion = 26.0; TestTargetID = 504EC3031FED79650016851F; }};', 1)
assert pbx.count('com.apple.product-type.bundle.ui-testing') == 1
pbx_path.write_text(pbx)

scheme = ET.Element('Scheme', LastUpgradeVersion='2600', version='1.3')
build = ET.SubElement(scheme, 'BuildAction', parallelizeBuildables='NO', buildImplicitDependencies='YES')
entries = ET.SubElement(build, 'BuildActionEntries')
def reference(parent, identifier, name, product):
    ET.SubElement(parent, 'BuildableReference', BuildableIdentifier='primary', BlueprintIdentifier=identifier, BuildableName=product, BlueprintName=name, ReferencedContainer='container:App.xcodeproj')
for identifier, name, product in [('504EC3031FED79650016851F', 'App', 'App.app'), (uid(16), 'MathariaUITests', 'MathariaUITests.xctest')]:
    entry = ET.SubElement(entries, 'BuildActionEntry', buildForTesting='YES', buildForRunning='NO', buildForProfiling='NO', buildForArchiving='NO', buildForAnalyzing='NO')
    reference(entry, identifier, name, product)
test = ET.SubElement(scheme, 'TestAction', buildConfiguration='Debug', selectedDebuggerIdentifier='Xcode.DebuggerFoundation.Debugger.LLDB', selectedLauncherIdentifier='Xcode.IDEFoundation.Launcher.LLDB', shouldUseLaunchSchemeArgsEnv='YES')
testables = ET.SubElement(test, 'Testables')
testable = ET.SubElement(testables, 'TestableReference', skipped='NO', parallelizable='NO')
reference(testable, uid(16), 'MathariaUITests', 'MathariaUITests.xctest')
macro = ET.SubElement(test, 'MacroExpansion')
reference(macro, '504EC3031FED79650016851F', 'App', 'App.app')
launch = ET.SubElement(scheme, 'LaunchAction', buildConfiguration='Debug', selectedDebuggerIdentifier='Xcode.DebuggerFoundation.Debugger.LLDB', selectedLauncherIdentifier='Xcode.IDEFoundation.Launcher.LLDB', launchStyle='0', useCustomWorkingDirectory='NO', ignoresPersistentStateOnLaunch='NO', debugDocumentVersioning='YES', debugServiceExtension='internal', allowLocationSimulation='YES')
runnable = ET.SubElement(launch, 'BuildableProductRunnable', runnableDebuggingMode='0')
reference(runnable, '504EC3031FED79650016851F', 'App', 'App.app')
ET.SubElement(launch, 'StoreKitConfigurationFileReference', identifier='../../MathariaUITests/Matharia.storekit')
scheme_dir = project / 'App.xcodeproj/xcshareddata/xcschemes'
scheme_dir.mkdir(parents=True, exist_ok=True)
ET.indent(scheme)
ET.ElementTree(scheme).write(scheme_dir / 'MathariaDeviceQA.xcscheme', encoding='utf-8', xml_declaration=True)
print(json.dumps({'scope': args.scope, 'gameCases': len(selected), 'instrumentedCopy': str(project)}))
