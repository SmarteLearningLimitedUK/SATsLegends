import XCTest
import StoreKitTest
import UIKit

/// Real XCUIApplication/WKWebView touches, rotation and app backgrounding.
/// Local StoreKit transactions only. No authentication credentials or live purchases.
final class MathariaUITests: XCTestCase {
    private var app: XCUIApplication!
    private var store: SKTestSession!
    private let useGameplayAccessFixture = false

    override func setUpWithError() throws {
        continueAfterFailure = false
        if !useGameplayAccessFixture {
            store = try SKTestSession(configurationFileNamed: "Matharia")
            store.disableDialogs = true
            try store.clearTransactions()
            try store.buyProduct(productIdentifier: "com.smartelearning.satslegends.matharia.monthly")
        }
        app = XCUIApplication(bundleIdentifier: "com.smartelearning.satslegends")
    }

    override func tearDownWithError() throws {
        if let app = app, app.state == .runningForeground { capture("final") }
        app?.terminate()
        try store?.clearTransactions()
        XCUIDevice.shared.orientation = .portrait
    }

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func button(_ label: String) -> XCUIElement { app.webViews.buttons[label].firstMatch }

    private func assertInterfaceOrientation(_ orientation: String) {
        let expected = NSPredicate { [weak self] _, _ in
            guard let frame = self?.app.windows.firstMatch.frame else { return false }
            return orientation == "landscape" ? frame.width > frame.height : frame.height > frame.width
        }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: expected, object: nil)], timeout: 10), .completed,
                       "The interface did not retain its declared \(orientation) orientation")
    }

    private func launch(_ route: String, orientation: UIDeviceOrientation, fullAccess: Bool = true, waitForWebView: Bool = true) {
        XCUIDevice.shared.orientation = orientation
        app.launchArguments = ["--matharia-native-ui-test"]
        app.launchEnvironment = ["MATHARIA_QA_ROUTE": route]
        if useGameplayAccessFixture { app.launchEnvironment["MATHARIA_QA_ACCESS"] = fullAccess ? "unlocked" : "locked" }
        app.launch()
        if waitForWebView {
            XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 35), "Native web view failed to load")
        }
    }

    private func skipOpening() {
        let skip = button("Skip intro")
        let start = button("Start adventure")
        let ready = NSPredicate { _, _ in
            (skip.exists && skip.isHittable) || (start.exists && start.isHittable)
        }
        let elapsed = Date()
        guard XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: ready, object: nil)], timeout: 75) == .completed else {
            XCTFail("Neither Skip intro nor Start adventure became available after 75 seconds")
            return
        }
        print("QA_COLD_READY first welcome action after \(Date().timeIntervalSince(elapsed)) seconds")
        if skip.exists && skip.isHittable { skip.tap() }
    }

    func inspectReadinessScreens() {
        launch("/play", orientation: .portrait)
        skipOpening()
        let start = button("Start adventure")
        XCTAssertTrue(start.waitForExistence(timeout: 75))
        tapEnabled(start)
        let map = button("Explore Island")
        XCTAssertTrue(map.waitForExistence(timeout: 75), "The first unlocked island did not appear")
        tapEnabled(map)
        let next = button("Next game")
        XCTAssertTrue(next.waitForExistence(timeout: 75))
        tapEnabled(next)
        tapEnabled(button("Previous game"))
        print("QA_HIERARCHY normal-island: \(app.debugDescription.prefix(5000))")
        let play = app.webViews.buttons.matching(NSPredicate(format: "label ==[c] %@", "Play Level 1")).firstMatch
        XCTAssertTrue(play.waitForExistence(timeout: 15))
        tapEnabled(play)
        let help = button("Tips: how to play")
        dismissBriefings()
        XCTAssertTrue(help.waitForExistence(timeout: 75), "Game controls did not appear from the normal launch button")
        print("QA_HIERARCHY normal-game: \(app.debugDescription.prefix(5000))")
        tapEnabled(help)
        tapEnabled(button("Back to mission"))
        capture("canary-normal-game")
        app.terminate()
        launch("/game/1/7", orientation: .portrait)
        XCTAssertTrue(help.waitForExistence(timeout: 75), "The post-launch fixture did not enter Prime Pop")
        dismissBriefings()
        tapEnabled(help)
        tapEnabled(button("Back to mission"))
    }

    func testPortraitDefaultWhenLaunchedSideways() {
        launch("/play", orientation: .landscapeLeft)
        skipOpening()
        XCTAssertTrue(button("Start adventure").waitForExistence(timeout: 35))
        assertInterfaceOrientation("portrait")
        XCUIDevice.shared.orientation = .landscapeRight
        assertInterfaceOrientation("portrait")
        capture("welcome-portrait-lock")
    }

    private func dismissBriefings() {
        for _ in 0..<4 {
            let primary = app.webViews.buttons.matching(NSPredicate(format: "label MATCHES[c] %@", "(Start.*|Begin.*|Let.s.*|Launch mock adventure|Back to mission|Continue.*)")).firstMatch
            if primary.waitForExistence(timeout: 2) && primary.isHittable { primary.tap() } else { break }
        }
    }

    private func waitForGameControls() {
        let tips = button("Tips: how to play")
        let briefing = app.webViews.buttons.matching(NSPredicate(format: "label MATCHES[c] %@",
            "(Start.*|Begin.*|Let.s.*|Launch mock adventure|Back to mission|Continue.*)")).firstMatch
        let ready = NSPredicate { _, _ in tips.exists || (briefing.exists && briefing.isHittable) }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: ready, object: nil)], timeout: 75), .completed,
                       "Neither a game briefing nor the help control appeared")
        dismissBriefings()
        XCTAssertTrue(tips.waitForExistence(timeout: 25), "Game help was unavailable after the briefing")
    }

    private func exercise(route: String, title: String, orientation: String) throws {
        launch(route, orientation: orientation == "portrait" ? .portrait : .landscapeLeft)
        waitForGameControls()
        assertInterfaceOrientation(orientation)
        let scan = button("Scan the power cells")
        if scan.exists && scan.isEnabled && scan.isHittable { scan.tap() }
        capture("\(title)-game")

        let tips = button("Tips: how to play")
        XCTAssertTrue(tips.isHittable, "Help is clipped or obstructed")
        tips.tap()
        let back = button("Back to mission")
        XCTAssertTrue(back.waitForExistence(timeout: 8), "Help did not open")
        capture("\(title)-help")
        XCTAssertTrue(back.isHittable, "Help dismissal is clipped")
        back.tap()

        // A real SpringBoard transition exercises the Capacitor App lifecycle plugin.
        backgroundAndResume()
        XCTAssertTrue(tips.waitForExistence(timeout: 12), "Game did not recover after backgrounding")
        capture("\(title)-resumed")

        XCUIDevice.shared.orientation = .portrait
        assertInterfaceOrientation("portrait")
        if orientation == "landscape" {
            let prompt = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Turn your device sideways")).firstMatch
            XCTAssertTrue(prompt.waitForExistence(timeout: 25), "Portrait rotation guidance is missing")
            let back = button("Back to island")
            XCTAssertTrue(back.exists && back.isHittable, "The rotation guard's Back control must be available")
            XCTAssertFalse(tips.exists && tips.isHittable, "Portrait gameplay must stay hidden behind the rotation prompt")
        }
        capture("\(title)-portrait-rotation")
        XCUIDevice.shared.orientation = .landscapeRight
        assertInterfaceOrientation(orientation)
        capture("\(title)-landscape-right")
        XCUIDevice.shared.orientation = orientation == "portrait" ? .portrait : .landscapeLeft
        XCTAssertTrue(tips.waitForExistence(timeout: 8))

        // Timed games can legitimately end during UI automation. Exercise the
        // real retry action instead of treating their result screen as a crash.
        let retry = button("Retry")
        if retry.exists && retry.isHittable {
            capture("\(title)-timed-result")
            retry.tap()
            dismissBriefings()
            XCTAssertTrue(tips.waitForExistence(timeout: 10), "Retry did not restore the game")
            capture("\(title)-retry")
        }
        let exit = button("Back")
        XCTAssertTrue(exit.waitForExistence(timeout: 10) && exit.isHittable, "Back control missing or clipped")
        exit.tap()
        XCTAssertTrue(app.webViews.staticTexts["Choose a level"].firstMatch.waitForExistence(timeout: 12), "Back did not return to the island")
        assertInterfaceOrientation("portrait")
        capture("\(title)-island")
    }

    private func exerciseCalm(title: String, orientation: String) {
        launch("/wellbeing", orientation: .portrait)
        let activity = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(activity.waitForExistence(timeout: 25), "Calm activity missing from hub")
        for _ in 0..<5 {
            if activity.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(activity.isHittable, "Calm activity cannot be reached by scrolling")
        activity.tap()
        XCUIDevice.shared.orientation = orientation == "landscape" ? .landscapeLeft : .portrait
        let exit = button("Back").waitForExistence(timeout: 5) ? button("Back") : button("Back to adventure")
        XCTAssertTrue(exit.waitForExistence(timeout: 15), "Calm activity failed to open")
        capture("\(title)-activity")
        backgroundAndResume()
        XCTAssertTrue(exit.waitForExistence(timeout: 10))
        capture("\(title)-resumed")
        XCTAssertTrue(exit.isHittable, "Calm exit clipped or obstructed")
        exit.tap()
        capture("\(title)-exit")
    }

    private func waitUntilEnabled(_ control: XCUIElement) {
        XCTAssertTrue(control.waitForExistence(timeout: 75), "Control did not appear: \(control)")
        if !control.isEnabled {
            let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: control)
            XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 45), .completed, "Disabled control: \(control)")
        }
        XCTAssertTrue(control.isHittable, "Control is obstructed: \(control.label), frame \(control.frame)")
    }

    private func tapEnabled(_ control: XCUIElement) {
        waitUntilEnabled(control)
        control.tap()
    }

    private func backgroundAndResume() {
        XCUIDevice.shared.press(.home)
        let backgrounded = NSPredicate { [weak self] _, _ in
            guard let state = self?.app.state else { return false }
            return state == .runningBackground || state == .runningBackgroundSuspended
        }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: backgrounded, object: nil)], timeout: 25), .completed,
                       "The app did not enter the background after pressing Home")
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20))
    }

    func testLavaPathCompletesWithTouchKeypad() throws {
        launch("/game/6/3", orientation: .landscapeLeft)
        waitForGameControls()
        let promptPattern = try NSRegularExpression(pattern: #"Convert ([0-9,]+) (cm|m) into (cm|m)\."#)
        for step in 0..<10 {
            // The counter advances before the replacement question is ready.
            let trigger = button("Enter answer")
            waitUntilEnabled(trigger)
            // WebKit may expose consecutive text nodes as separate AX elements.
            // Read one native hierarchy snapshot for the displayed count and stem.
            let tree = app.webViews.firstMatch.debugDescription
            let labels = tree.split(whereSeparator: \.isNewline).compactMap { line -> String? in
                guard line.contains("StaticText, "), let start = line.range(of: "label: '") else { return nil }
                return line[start.upperBound...].split(separator: "'", maxSplits: 1).first.map(String.init)
            }.joined(separator: " ")
            XCTAssertNotNil(labels.range(of: #"(?<!\d)\#(step)\s*/\s*10\s*safe crossings"#, options: [.regularExpression, .caseInsensitive]),
                            "Missing displayed crossing count for step \(step)")
            let text = labels as NSString
            let match = try XCTUnwrap(promptPattern.firstMatch(in: labels, range: NSRange(location: 0, length: text.length)))
            let amount = try XCTUnwrap(Int(text.substring(with: match.range(at: 1)).replacingOccurrences(of: ",", with: "")))
            let answer = text.substring(with: match.range(at: 2)) == "m" ? amount * 100 : amount / 100
            trigger.tap()
            let field = app.webViews.textFields.firstMatch
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            for digit in String(answer) { button(String(digit)).tap() }
            XCTAssertEqual(field.value as? String, String(answer))
            XCTAssertFalse(app.keyboards.firstMatch.exists, "A system keyboard obscured the custom number pad")
            if step == 0 { capture("lava-custom-keypad") }
            tapEnabled(button("Submit answer"))
        }
        XCTAssertTrue(app.webViews.staticTexts.matching(NSPredicate(format: "label ==[c] 'Level complete'")).firstMatch.waitForExistence(timeout: 12))
        capture("lava-touch-completion")
        app.terminate()
        launch("/island/6", orientation: .portrait)
        let next = button("Next game")
        XCTAssertTrue(next.waitForExistence(timeout: 25))
        let group = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == 'Lava Path'")).firstMatch
        for _ in 0..<8 {
            if group.exists && group.isHittable { break }
            tapEnabled(next)
        }
        tapEnabled(group)
        let saved = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'Level 1, 3 of 3 brainpower'")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 8), "The three earned gems were missing after relaunch")
        capture("lava-saved-rewards")
    }

    // The simulator publishes only the current visible UI. Every interaction is a UIKit touch.
    private struct CoordinateControl: Decodable {
        let label: String
        let x: CGFloat
        let y: CGFloat
        let enabled: Bool
        let hit: Bool
    }

    private struct CoordinateState: Decodable {
        let route: String
        let width: Double
        let height: Double
        let prompt: String?
        let counter: String?
        let body: String?
        let fieldValue: String?
        let level1Label: String?
        let gameKey: String?
        let controls: [CoordinateControl]

        func target(_ label: String) -> CoordinateControl? {
            controls.first {
                $0.label == label && $0.enabled && $0.hit && (0...1).contains($0.x) && (0...1).contains($0.y)
            }
        }

        var description: String {
            "\(route) \(width)x\(height) · \(counter ?? "") · \(prompt ?? "") · field=\(fieldValue ?? "nil") · \(level1Label ?? "") · " +
                controls.filter { $0.hit }.map(\.label).joined(separator: ", ") + " · " + String((body ?? "").prefix(160))
        }
    }

    private func coordinateState(_ expectation: String, timeout: TimeInterval = 30,
                                 until matches: (CoordinateState) -> Bool) async throws -> CoordinateState {
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:17641/state"))
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        let configuration = URLSessionConfiguration.ephemeral
        configuration.waitsForConnectivity = false
        configuration.timeoutIntervalForResource = 5
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        var lastObservation = "no simulator observation"
        var lastRead = "not attempted"
        var attempts = 0
        while ProcessInfo.processInfo.systemUptime < deadline {
            attempts += 1
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData,
                                     timeoutInterval: min(4, max(0.1, deadline - ProcessInfo.processInfo.systemUptime)))
            request.setValue("close", forHTTPHeaderField: "Connection")
            do {
                let (data, response) = try await session.data(for: request)
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                lastRead = "HTTP \(status)"
                if status == 200 {
                    let state = try JSONDecoder().decode(CoordinateState.self, from: data)
                    if matches(state) { return state }
                    lastObservation = state.description
                }
            } catch {
                try Task.checkCancellation()
                lastRead = String(describing: error)
            }
            try await Task.sleep(nanoseconds: 150_000_000)
        }
        throw NSError(domain: "MathariaCoordinateQA", code: 2,
                      userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for \(expectation) after \(attempts) reads. Transport: \(lastRead). Last state: \(lastObservation)"])
    }

    private func coordinateTap(_ label: String, in state: CoordinateState) throws {
        let control = try XCTUnwrap(state.target(label), "No visible enabled touch target for \(label). \(state.description)")
        app.coordinate(withNormalizedOffset: CGVector(dx: control.x, dy: control.y)).tap()
    }

    @MainActor func inspectCoordinateJourney() async throws {
        let lava = "/game/6/3"
        if app.state == .runningForeground || app.state == .runningBackground || app.state == .runningBackgroundSuspended {
            app.activate()
            XCUIDevice.shared.orientation = .landscapeLeft
        } else {
            launch(lava, orientation: .landscapeLeft, waitForWebView: false)
        }
        let pattern = try NSRegularExpression(pattern: #"Convert ([0-9,]+) (cm|m) into (cm|m)\."#)
        for step in 0..<10 {
            let ready = try await coordinateState("crossing \(step) and its answer control", timeout: step == 0 ? 120 : 25) {
                $0.route == lava && $0.width > $0.height && $0.counter == "\(step)/10 safe crossings" &&
                    $0.target("Enter answer") != nil && $0.prompt != nil
            }
            let question = try XCTUnwrap(ready.prompt) as NSString
            let match = try XCTUnwrap(pattern.firstMatch(in: question as String, range: NSRange(location: 0, length: question.length)),
                                      "Unrecognised Level 1 conversion: \(question)")
            let value = try XCTUnwrap(Int(question.substring(with: match.range(at: 1)).replacingOccurrences(of: ",", with: "")))
            let from = question.substring(with: match.range(at: 2))
            let to = question.substring(with: match.range(at: 3))
            XCTAssertNotEqual(from, to)
            if from == "cm" { XCTAssertEqual(value % 100, 0, "Level 1 returned a non-whole-metre conversion") }
            let answer = String(from == "m" ? value * 100 : value / 100)
            try coordinateTap("Enter answer", in: ready)
            var field = try await coordinateState("empty custom keypad at crossing \(step)") {
                $0.route == lava && $0.target("0") != nil && $0.fieldValue == ""
            }
            if step == 0 {
                XCTAssertFalse(app.keyboards.firstMatch.exists, "The iOS keyboard covers the custom keypad")
                capture("lava-coordinate-keypad")
            }
            var entered = ""
            for digit in answer {
                try coordinateTap(String(digit), in: field)
                entered.append(digit)
                field = try await coordinateState("keypad entry \(entered) at crossing \(step)") {
                    $0.route == lava && $0.fieldValue == entered
                }
            }
            try coordinateTap("Submit answer", in: field)
            print("QA_LAVA_TOUCH submitted crossing \(step + 1): \(question) = \(answer)")
        }
        _ = try await coordinateState("Lava Path victory after ten submissions", timeout: 35) {
            $0.route == lava && ($0.body ?? "").localizedCaseInsensitiveContains("Level complete")
        }
        capture("lava-coordinate-victory")

        app.terminate()
        let island = "/island/6"
        launch(island, orientation: .portrait, waitForWebView: false)
        var selection = try await coordinateState("Measurement Mountain after relaunch", timeout: 120) {
            $0.route == island && $0.height > $0.width && $0.gameKey != nil && $0.target("Next game") != nil
        }
        for _ in 0..<8 {
            if selection.gameKey == "unit_mixer" { break }
            let previousKey = selection.gameKey
            let target = selection.target("Lava Path") != nil ? "Lava Path" : "Next game"
            try coordinateTap(target, in: selection)
            selection = try await coordinateState("carousel moved from \(previousKey ?? "")") {
                $0.route == island && $0.gameKey != nil && $0.gameKey != previousKey
            }
        }
        XCTAssertEqual(selection.gameKey, "unit_mixer", "The carousel did not reach Lava Path")
        let saved = try await coordinateState("three saved gems for Lava Path level 1") {
            $0.route == island && $0.gameKey == "unit_mixer" && $0.level1Label == "Complete Level 1, 3 of 3 brainpower"
        }
        print("QA_LAVA_TOUCH after relaunch: \(saved.level1Label ?? "")")
        capture("lava-coordinate-saved-gems")
    }

    func testIslandGameCarousel() {
        launch("/island/2", orientation: .portrait)
        let next = button("Next game")
        XCTAssertTrue(next.waitForExistence(timeout: 25) && next.isHittable)
        capture("island-initial")
        next.tap()
        capture("island-next-game")
        let previous = button("Previous game")
        XCTAssertTrue(previous.exists && previous.isHittable)
        previous.tap()
        XCTAssertTrue(app.webViews.staticTexts["Choose a level"].firstMatch.exists)
        capture("island-previous-game")
    }

    func testWelcomeOpensNativeAdventure() {
        launch("/play", orientation: .portrait)
        skipOpening()
        let start = button("Start adventure")
        XCTAssertTrue(start.waitForExistence(timeout: 25) && start.isHittable)
        capture("welcome")
        start.tap()
        let explore = app.webViews.buttons.matching(NSPredicate(format: "label IN %@", ["Explore Island", "View levels"])).firstMatch
        XCTAssertTrue(explore.waitForExistence(timeout: 15) && explore.isHittable, "Start adventure did not open the world map")
        XCTAssertFalse(button("Next game").exists, "Start adventure skipped to an island's game list")
        capture("welcome-to-map")
        explore.tap()
        XCTAssertTrue(button("Next game").waitForExistence(timeout: 75))
        XCTAssertEqual(app.state, .runningForeground, "Adventure left the native app")
        capture("map-to-island")
        let play = app.webViews.buttons.matching(NSPredicate(format: "label ==[c] %@", "Play Level 1")).firstMatch
        tapEnabled(play)
        waitForGameControls()
        tapEnabled(button("Tips: how to play"))
        tapEnabled(button("Back to mission"))
        capture("normal-island-to-game")
    }

    func testUnsubscribedPaidAccessRemainsLocked() throws {
        try store?.clearTransactions()
        launch("/game/1/5", orientation: .portrait, fullAccess: false)
        let parentGate = app.webViews.staticTexts["A quick parent check."].firstMatch
        XCTAssertTrue(parentGate.waitForExistence(timeout: 75), "Locked mission must route purchases through the parent check")
        if useGameplayAccessFixture {
            // A clean simulator has no enrolled device owner. Exercise the app's
            // unmodified LocalAuthentication bridge and its fail-closed result.
            tapEnabled(button("Verify on this device"))
            let unavailable = app.webViews.staticTexts["Set up a device passcode in Settings to open the parent area."].firstMatch
            XCTAssertTrue(unavailable.waitForExistence(timeout: 25), "The device-owner bridge did not return the expected no-passcode outcome")
            XCTAssertTrue(parentGate.exists, "A device without a passcode opened the parent area")
        }
        let close = button("Close")
        XCTAssertTrue(close.isHittable)
        close.tap()
        XCTAssertTrue(app.webViews.staticTexts["This mission is part of the full adventure."].firstMatch.waitForExistence(timeout: 10))
        XCTAssertFalse(button("Tips: how to play").exists, "Locked game route must stay inaccessible to the learner")
        capture("paid-access-locked")
    }

    // GENERATED_GAME_TESTS
}
