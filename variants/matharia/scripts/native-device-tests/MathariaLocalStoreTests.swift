import XCTest
import UIKit
import StoreKit
import StoreKitTest

#if !targetEnvironment(simulator)
#error("Local StoreKit tests require an ad hoc Debug simulator build")
#endif

/// Xcode's local transaction ledger only. No direct route, guest or entitlement injection.
final class MathariaLocalStoreTests: XCTestCase {
    private var app: XCUIApplication!
    private var local: SKTestSession!

    override func setUpWithError() throws {
        continueAfterFailure = false
        executionTimeAllowance = 480
        XCUIDevice.shared.orientation = .portrait
        app = XCUIApplication(bundleIdentifier: "com.smartelearning.satslegends")
        app.launchArguments = []
        app.launchEnvironment = [:]
        local = try SKTestSession(configurationFileNamed: "Matharia")
        local.disableDialogs = true
        local.timeRate = .realTime
        local.clearTransactions()
        XCTAssertTrue(local.allTransactions().isEmpty, "Each case needs a clean local ledger")
    }

    override func tearDownWithError() throws {
        app?.terminate()
        if let local = local {
            local.clearTransactions()
            XCTAssertTrue(local.allTransactions().isEmpty, "Local purchases must be removed between cases")
        }
    }

    private func capture(_ name: String) {
        let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    private func button(_ name: String) -> XCUIElement { app.webViews.buttons[name].firstMatch }
    private func usable(_ item: XCUIElement) -> Bool { item.exists && item.isEnabled && item.isHittable }

    private func waitFor(_ reason: String, _ condition: @escaping () -> Bool) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in condition() }, object: nil)
        let result = XCTWaiter.wait(for: [expectation], timeout: 55)
        if result != .completed { capture("failed-" + reason) }
        XCTAssertEqual(result, .completed, reason)
    }

    private func tap(_ item: XCUIElement, _ label: String) {
        waitFor(label) { self.usable(item) }
        item.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    private func openAcropolis(granted: Bool) {
        let began = ProcessInfo.processInfo.systemUptime
        app.launch()
        let skip = button("Skip intro")
        let play = button("Play intro")
        let start = button("Start adventure")
        var skips = 0
        var plays = 0
        while ProcessInfo.processInfo.systemUptime - began < 210 {
            if usable(start) && !skip.exists { break }
            if usable(skip) && skips < 2 {
                skip.tap()
                skips += 1
            } else if usable(play) && plays < 2 {
                play.tap()
                plays += 1
            }
            Thread.sleep(forTimeInterval: 0.6)
        }
        guard usable(start) && !skip.exists else {
            capture("failed-welcome")
            XCTFail("Welcome did not become usable within 210 seconds")
            return
        }
        Thread.sleep(forTimeInterval: 1.2)
        tap(start, "start-adventure")
        let hero = button("Next hero")
        // Do not interact with the guest map while a paid entitlement is still loading.
        let island = button(granted ? "Explore Arithmetic Acropolis" : "View levels in Arithmetic Acropolis")
        waitFor("guest-start") { self.usable(hero) || self.usable(island) }
        // The clean simulator has no profile. Later cases retain this offline guest only.
        if usable(hero) {
            let name = app.webViews.textFields.firstMatch
            let begin = button("Begin adventure")
            tap(hero, "choose-hero")
            waitFor("hero-name") { self.usable(name) && begin.exists }
            Thread.sleep(forTimeInterval: 1.2)
            name.tap()
            name.typeText("Nova\n")
            waitFor("hero-confirmation") {
                self.usable(island) || (self.usable(begin) && !self.app.keyboards.firstMatch.exists)
            }
            if !island.exists { tap(begin, "begin-adventure") }
        }
        waitFor("map") { self.usable(island) }
        Thread.sleep(forTimeInterval: 1.2)
        XCTAssertFalse(button(granted ? "View levels in Arithmetic Acropolis" : "Explore Arithmetic Acropolis").exists)
        tap(island, "arithmetic-acropolis")
        // The practice button identifies the selected game. It is never tapped.
        let practice = button("Play Place Value Panic Practice")
        waitFor("place-value-panic-selected") { practice.exists && self.button("Next game").exists }
        Thread.sleep(forTimeInterval: 1.2)
    }

    func test01GuestMeetsParentCheck() throws {
        openAcropolis(granted: false)
        let unlock = button("Unlock")
        waitFor("guest-locked") { self.usable(unlock) }
        XCTAssertFalse(button("Play Level 1").exists)
        capture("guest-scored-locked")
        tap(unlock, "open-parent-check")
        let gate = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Parent check")).firstMatch
        let setup = button("Set up parent PIN")
        waitFor("locked-parent-check") { gate.exists && self.usable(setup) }
        XCTAssertFalse(button("Tips: how to play").exists)
        XCTAssertFalse(app.webViews.links["Privacy"].firstMatch.exists)
        XCTAssertTrue(local.allTransactions().isEmpty)
        capture("guest-parent-check")
        // End here. Never answer a parent challenge, set a PIN or open a paywall.
    }

    @MainActor private func checkGrant(_ cadence: String) async throws {
        guard #available(iOS 17.0, *) else {
            XCTFail("This isolated test requires the modern local StoreKit test API")
            return
        }
        let id = "com.smartelearning.satslegends.matharia." + cadence
        let transaction = try await local.buyProduct(identifier: id, options: [])
        XCTAssertEqual(transaction.environment, .xcode)
        XCTAssertEqual(transaction.productID, id)
        XCTAssertEqual(transaction.productType, .autoRenewable)
        XCTAssertNil(transaction.revocationDate)
        XCTAssertGreaterThan(try XCTUnwrap(transaction.expirationDate), Date())
        XCTAssertEqual(local.allTransactions().map(\.productIdentifier), [id])
        openAcropolis(granted: true)
        let level = button("Play Level 1")
        waitFor(cadence + "-scored-ready") { self.usable(level) }
        XCTAssertFalse(button("Unlock").exists)
        capture(cadence + "-scored-ready")
        tap(level, cadence + "-play-level-1")
        let tips = button("Tips: how to play")
        let digit = app.webViews.buttons.matching(NSPredicate(format: "label MATCHES %@", "^Digit [0-9]$")).firstMatch
        waitFor(cadence + "-scored-game") { self.usable(tips) && self.usable(digit) }
        XCTAssertFalse(button("Start practice").exists)
        XCTAssertFalse(button("Set up parent PIN").exists)
        XCTAssertEqual(local.allTransactions().map(\.productIdentifier), [id])
        capture(cadence + "-scored-game")
    }

    @MainActor func test02MonthlyGrantOnly() async throws { try await checkGrant("monthly") }
    @MainActor func test03AnnualGrantOnly() async throws { try await checkGrant("yearly") }
}
