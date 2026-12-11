import XCTest
import UIKit

final class LexcoriaUITests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "com.smartelearning.lexcoria")

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
    }

    override func tearDown() {
        app.terminate()
        XCUIDevice.shared.orientation = .portrait
        super.tearDown()
    }

    private func button(_ label: String) -> XCUIElement {
        app.webViews.buttons[label].firstMatch
    }

    private func heroConfirmation() -> XCUIElement {
        // The gold CTA's lettering is uppercased by the UI. iOS may expose
        // the rendered label on the button or on its nested text element.
        let title = NSPredicate(format: "label CONTAINS[c] %@ OR identifier ==[c] %@", "begin adventure", "begin adventure")
        let control = app.buttons.matching(title).firstMatch
        if control.exists { return control }
        return app.descendants(matching: .any).matching(title).firstMatch
    }

    private func captureFailure(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        print(String(app.debugDescription.prefix(12000)))
    }

    private func require(_ element: XCUIElement, hittable: Bool = false, timeout: TimeInterval = 30) {
        let visible = NSPredicate { _, _ in element.exists && (!hittable || element.isHittable) }
        let outcome = XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: visible, object: nil)], timeout: timeout)
        if outcome != .completed {
            captureFailure("element-missing")
        }
        XCTAssertEqual(outcome, .completed, "Required element did not become available: \(element.debugDescription)")
    }

    private func requireLandscape(_ landscape: Bool) {
        let visible = NSPredicate { [self] _, _ in
            let frame = app.windows.firstMatch.frame
            return landscape ? frame.width > frame.height : frame.height > frame.width
        }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: visible, object: nil)], timeout: 15), .completed,
                       "Expected a \(landscape ? "landscape" : "portrait") window")
    }

    private func launch(_ scenario: String) {
        app.launchEnvironment["LEXCORIA_QA_SCENARIO"] = scenario
        app.launch()
        require(app.webViews.firstMatch, timeout: 90)
    }

    private func textContaining(_ label: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS[c] %@", label)).firstMatch
    }

    func testColdLaunch() {
        launch("signed-out")
        requireLandscape(false)
        require(button("Sign in"), hittable: true)
        XCTAssertTrue(app.webViews.secureTextFields.firstMatch.exists, "Parent sign-in should show a password field")
        let recovery = app.webViews.links["Forgot password?"].firstMatch
        require(recovery, hittable: true)
        recovery.tap()
        require(button("Send reset email"), hittable: true)
    }

    func testLandscapeRotationAndResume() {
        launch("rotate")
        XCUIDevice.shared.orientation = .landscapeRight
        requireLandscape(true)
        let tips = button("Tips: how to play")
        require(tips, hittable: true)
        tips.tap()
        let close = button("Close help")
        require(close, hittable: true)
        close.tap()

        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10))
        app.activate()
        requireLandscape(true)
        require(tips, hittable: true)
        button("Back").tap()
        let island = button("Back to islands")
        require(island, hittable: true)
        XCUIDevice.shared.orientation = .portrait
        requireLandscape(false)
        require(island, hittable: true)
    }

    func testSavedProgressSurvivesRelaunch() {
        launch("build-save")
        let next = button("Next hero")
        require(next, hittable: true)
        next.tap()
        require(textContaining("Bran"))
        let confirm = heroConfirmation()
        require(confirm, hittable: true)
        confirm.tap()
        let grounds = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Select GPS Grounds")).firstMatch
        require(grounds)
        app.terminate()

        launch("restore-save")
        require(textContaining("137 XP"))
        require(textContaining("Bran"))
    }
}
