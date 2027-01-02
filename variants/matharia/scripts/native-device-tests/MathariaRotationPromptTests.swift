import XCTest
import UIKit

/// Rotation regression only: the real WKWebView and native shell, with no purchases.
final class MathariaUITests: XCTestCase {
    private var app: XCUIApplication!
    override func setUpWithError() throws {
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: "com.smartelearning.satslegends")
    }
    override func tearDownWithError() throws {
        app?.terminate()
    }
    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
    private func waitFor(_ message: String, _ check: @escaping () -> Bool) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in check() }, object: nil)
        let result = XCTWaiter.wait(for: [expectation], timeout: 45)
        if result != .completed {
            capture("failed-rotation-check")
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = message
            tree.lifetime = .keepAlways
            add(tree)
        }
        XCTAssertEqual(result, .completed, message)
    }
    // Start on the genuine welcome screen. No arguments, URL injection, preloaded
    // player, subscription, access fixture, or Learning Support overrides.
    private func tap(_ item: XCUIElement, _ reason: String) {
        waitFor(reason) { item.exists && item.isHittable }
        item.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }
    private func launch(_ route: String, orientation: UIDeviceOrientation, fresh: Bool = false) {
        XCTAssertEqual(route, "/game/1/2")
        executionTimeAllowance = 480
        if !fresh {
            XCUIDevice.shared.orientation = orientation
            app.launchArguments = []
            app.launchEnvironment = [:]
            app.launch()
            XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 35))
            let skip = app.webViews.buttons["Skip intro"].firstMatch
            let start = app.webViews.buttons["Start adventure"].firstMatch
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                (skip.exists && skip.isHittable) || (start.exists && start.isHittable)
            }, object: nil)
            let result = XCTWaiter.wait(for: [ready], timeout: 150)
            if result != .completed { capture("cold-restart-missing-controls") }
            XCTAssertEqual(result, .completed, "Restart must render the intro or the welcome screen")
            if skip.exists && skip.isHittable {
                skip.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            }
        }
        let start = app.webViews.buttons["Start adventure"].firstMatch
        let hero = app.webViews.buttons["Next hero"].firstMatch
        let island = app.webViews.buttons["View levels in Arithmetic Acropolis"].firstMatch
        tap(start, "Start adventure should be usable")
        waitFor("A first visit should offer a hero, returning players should see the world map") {
            (hero.exists && hero.isHittable) || (island.exists && island.isHittable)
        }
        if fresh {
            XCTAssertTrue(hero.exists, "A clean install must offer hero selection")
            let field = app.webViews.textFields.firstMatch
            let begin = app.webViews.buttons["Begin adventure"].firstMatch
            tap(hero, "Change hero")
            waitFor("New player must be able to name their hero") {
                field.exists && field.isHittable && begin.exists
            }
            Thread.sleep(forTimeInterval: 1.2)
            capture("selection-new-hero")
            field.tap()
            field.typeText("Nova\n")
            waitFor("Confirm nickname and reach map") {
                (island.exists && island.isHittable) || (begin.exists && begin.isHittable && !self.app.keyboards.firstMatch.exists)
            }
            if !island.exists && begin.exists && begin.isHittable {
                tap(begin, "Confirm new adventure")
            }
        } else {
            XCTAssertFalse(hero.exists, "Saved guest should not be sent through onboarding again")
        }
        waitFor("Open Arithmetic Acropolis from the world map") { island.exists && island.isHittable }
        Thread.sleep(forTimeInterval: 1.2)
        if fresh { capture("guest-world-map") }
        tap(island, "Enter Arithmetic Acropolis")
        let next = app.webViews.buttons["Next game"].firstMatch
        let first = app.webViews.buttons["Play Place Value Panic Practice"].firstMatch
        let play = app.webViews.buttons["Play Number Line Ninja Practice"].firstMatch
        waitFor("Expected the free practice selection") {
            next.exists && next.isHittable && (first.exists || play.exists)
        }
        if !play.exists { tap(next, "Select Number Line Ninja") }
        waitFor("Number Line Ninja Practice must be free") { play.exists && play.isHittable }
        Thread.sleep(forTimeInterval: 1.2)
        if fresh { capture("guest-number-line-ninja") }
        if orientation == .landscapeLeft { XCUIDevice.shared.orientation = .landscapeLeft }
        tap(play, "Open Number Line Ninja Practice")
    }
    private var prompt: XCUIElement { app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Turn your device sideways")).firstMatch }
    private var tips: XCUIElement { app.webViews.buttons["Tips: how to play"].firstMatch }
    private func assertPortraitPrompt() {
        let back = app.webViews.buttons["Back to island"].firstMatch
        // WebKit exposes headings as non-tappable accessibility groups.
        // The text must exist; the actual action must be tappable.
        waitFor("Turn-device prompt must be visible and usable") { self.prompt.exists && back.exists && back.isHittable }
        XCTAssertFalse(tips.exists && tips.isHittable, "The landscape game must not be playable behind the prompt")
        XCTAssertTrue(back.exists && back.isHittable)
    }
    private func assertLandscapeGame() {
        waitFor("Rotation prompt must disappear") { !self.prompt.exists }
        let start = app.webViews.buttons["Start practice"].firstMatch
        waitFor("Game or its practice briefing must be ready") {
            (self.tips.exists && self.tips.isHittable) || (start.exists && start.isHittable)
        }
        if start.exists && start.isHittable {
            start.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        waitFor("Game controls must become usable after turning sideways") { self.tips.exists && self.tips.isHittable }
    }
    func testOpeningUprightAndTurningBackDuringPlay() {
        launch("ROTATION_GAME_ROUTE", orientation: .portrait)
        assertPortraitPrompt()
        capture("opening-upright-turn-device-prompt")
        XCUIDevice.shared.orientation = .landscapeLeft
        assertLandscapeGame()
        capture("sideways-game-ready")
        XCUIDevice.shared.orientation = .portrait
        assertPortraitPrompt()
        capture("return-to-portrait-turn-device-prompt")
        if UIDevice.current.userInterfaceIdiom == .phone {
            let window = app.windows.firstMatch
            XCTAssertGreaterThan(window.frame.height, window.frame.width)
            let bottom = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.997))
            let above = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.55))
            bottom.press(forDuration: 0.02, thenDragTo: above, withVelocity: .fast, thenHoldForDuration: 0)
        } else {
            // The app window need not reach the iPad screen edge in multitasking.
            XCUIDevice.shared.press(.home)
        }
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10), "The Home gesture must leave the game")
        app.activate()
        assertPortraitPrompt()
        XCUIDevice.shared.orientation = .landscapeRight
        assertLandscapeGame()
        capture("sideways-resumed-after-backgrounding")
    }
    func testOpeningWhileAlreadySideways() {
        launch("ROTATION_GAME_ROUTE", orientation: .landscapeLeft)
        assertLandscapeGame()
        capture("already-sideways-launch")
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10))
        XCUIDevice.shared.orientation = .portrait
        app.activate()
        assertPortraitPrompt()
    }
    // This case is first in the scheme's serial, alphabetical XCTest order.
    // Its launch must have no route, learner, entitlement or skip-video fixture.
    private func verifyColdWelcome() -> Bool {
        XCUIDevice.shared.orientation = .portrait
        app.launchArguments = []
        app.launchEnvironment = [:]
        let began = ProcessInfo.processInfo.systemUptime
        func elapsed() -> TimeInterval { ProcessInfo.processInfo.systemUptime - began }
        app.launch()
        capture("startup-launched")
        let skip = app.webViews.buttons["Skip intro"].firstMatch
        let play = app.webViews.buttons["Play intro"].firstMatch
        let start = app.webViews.buttons["Start adventure"].firstMatch
        var sawIntro = false
        var playRequests = 0
        var playWasVisible = false
        while elapsed() < 210 {
            if !sawIntro && skip.exists && skip.isHittable {
                sawIntro = true
                capture("startup-skip-visible")
                print("QA73 Skip intro visible after \(elapsed())s")
            }
            if start.exists && start.isHittable && !skip.exists && app.state == .runningForeground {
                capture("startup-welcome-ready")
                print("QA73 Start adventure after \(elapsed())s, Play intro taps \(playRequests)")
                guard sawIntro, elapsed() <= 210, start.exists, start.isHittable else {
                    XCTFail("Intro was not observed or Start adventure was not usable within 210 seconds")
                    return false
                }
                Thread.sleep(forTimeInterval: 6)
                capture("startup-welcome-painted")
                XCTAssertTrue(start.exists && start.isHittable)
                return true
            }
            let playVisible = play.exists && play.isHittable
            if playVisible && !playWasVisible && playRequests < 2 {
                playRequests += 1
                capture("startup-play-required-\(playRequests)")
                play.tap()
            }
            playWasVisible = playVisible
            Thread.sleep(forTimeInterval: 0.5)
        }
        capture("startup-welcome-timeout")
        XCTFail("No usable Start adventure after \(elapsed())s. Intro seen \(sawIntro), Play intro taps \(playRequests)")
        return false
    }
    func testBackFromUprightPromptRestoresIslandControls() {
        executionTimeAllowance = 480
        guard verifyColdWelcome() else { return }
        launch("ROTATION_GAME_ROUTE", orientation: .portrait, fresh: true)
        assertPortraitPrompt()
        app.webViews.buttons["Back to island"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        let nextGame = app.webViews.buttons["Next game"].firstMatch
        waitFor("Leaving the rotation prompt must restore usable island controls") { nextGame.exists && nextGame.isHittable }
        XCTAssertFalse(tips.exists && tips.isHittable)
        capture("turn-device-back-to-island")
    }
}
