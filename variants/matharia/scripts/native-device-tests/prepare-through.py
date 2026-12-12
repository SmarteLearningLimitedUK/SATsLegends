"""Add simulator-only playthroughs to an extracted candidate prepared by prepare-project.py."""
import argparse
import base64
import json
import re
from pathlib import Path


def replace_once(source, anchor, replacement):
    if source.count(anchor) != 1:
        raise ValueError(f'Expected one simulator fixture anchor: {anchor}')
    return source.replace(anchor, replacement)


def methods(cases):
    if not isinstance(cases, list) or not cases:
        raise ValueError('Expected a non-empty list of simulator cases.')
    seen = set()
    for i, game in enumerate(cases):
        identifier, route, key = game['id'], game['route'], game['key']
        if (identifier in seen or not re.fullmatch(r'[a-zA-Z0-9_-]+', identifier)
                or not re.fullmatch(r'[a-zA-Z0-9_]+', key)
                or not re.fullmatch(r'/game/[0-9]+/[0-9]+|/wellbeing', route)
                or game['orientation'] not in ('portrait', 'landscape')):
            raise ValueError(f'Invalid or duplicate simulator case: {game}')
        seen.add(identifier)
        data = json.dumps(game, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        encoded = base64.b64encode(data).decode('ascii')
        landscape = 'true' if game['orientation'] == 'landscape' else 'false'
        yield (f'    @MainActor func testGame_{i:03d}_{key}() async throws {{\n'
               f'        try await play(id: "{identifier}", route: "{route}", landscape: {landscape}, '
               f'encodedGame: "{encoded}")\n    }}')


def prepare(args):
    root = args.candidate.resolve()
    templates = Path(__file__).resolve().parent
    project = root / 'variants/matharia/native/ios/App'
    tests = project / 'MathariaUITests/MathariaUITests.swift'
    scene = project / 'App/SceneDelegate.swift'
    driver = project / 'App/public/qa-through.js'
    if (not (root / 'MATHARIA-CANDIDATE.json').is_file() or not tests.is_file()
            or 'private let useGameplayAccessFixture = true' not in tests.read_text(encoding='utf-8')
            or driver.exists() or not driver.parent.is_dir()):
        raise ValueError('Prepare a fresh extracted candidate with --scope smoke --gameplay-access-fixture first.')
    cases = json.loads(args.cases.read_text(encoding='utf-8-sig'))
    source = (templates / 'ThroughUITests.swift').read_text(encoding='utf-8')
    source = replace_once(source, '// GENERATED_GAME_TESTS', '\n'.join(methods(cases)))
    if args.in_app:
        source = replace_once(source, 'private let useInAppInput = false', 'private let useInAppInput = true')
    swift = scene.read_text(encoding='utf-8')
    # Isolate synthetic profiles between routes in this temporary debug simulator.
    profile = "if(!localStorage.getItem('matharia-ios-player-v1'))"
    swift = replace_once(swift, profile, 'localStorage.clear();sessionStorage.clear();' + profile)
    support = "localStorage.setItem('matharia-ios-learning-support-v1',JSON.stringify({version:1,enabled:true,"
    swift = replace_once(swift, support, support if args.supported else support.replace('enabled:true', 'enabled:false'))
    anchor = ('webView?.configuration.userContentController.addUserScript(WKUserScript('
              'source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))')
    swift = replace_once(swift, anchor, anchor + '\n            if let webView = webView { MathariaThrough.install(in: webView) }')
    swift += '\n' + (templates / 'ThroughBridge.swift').read_text(encoding='utf-8')
    bundle = args.bundle.read_text(encoding='utf-8')
    if 'mathariaRun' not in bundle:
        raise ValueError('Expected a local simulator driver exposing window.mathariaRun.')
    bundle += '\n' + (templates / 'through-bootstrap.js').read_text(encoding='utf-8')
    driver.write_text(bundle, encoding='utf-8')
    tests.write_text(source, encoding='utf-8')
    scene.write_text(swift, encoding='utf-8')
    (root / 'selected-native-cases.json').write_text(json.dumps(cases, indent=2), encoding='utf-8')
    input_mode = 'simulator-dom' if args.in_app else 'XCTest'
    print(f'Prepared {len(cases)} simulator playthroughs. Input: {input_mode}. Learning Support enabled: {args.supported}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('candidate', type=Path)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('cases', type=Path)
    parser.add_argument('--supported', action='store_true', help='Use No Time Limit and Relaxed Practice on the simulator profile.')
    parser.add_argument('--in-app', action='store_true', help='Dispatch DOM gestures for layout QA while XCTest captures the simulator.')
    prepare(parser.parse_args())
