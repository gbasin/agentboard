import XCTest

/// A Toggle bound to a synced setting reads `NativePreferences.shared`, which
/// changes only when `PUT api/settings/synced` returns. While that write is
/// pending, Settings shows a "Saving…" row. On a starved runner the app can drop
/// a synthesized tap that lands on the switch: the binding never runs, no write
/// starts, and the switch keeps its value. Tap again only when neither a new
/// value nor a pending save shows that the previous tap arrived. A second tap
/// after one that arrived would switch the setting back.
///
/// A Toggle bound to a device-local `@AppStorage` key needs the same guard. It
/// never shows "Saving…": the value changes in the main-actor turn that handles
/// the touch, so a tap that arrived has changed the value before the tap returns.
extension XCUIApplication {
    func toggleSyncedSetting(_ toggle: XCUIElement, attempts: Int = 3) -> Bool {
        let before = toggle.value as? String
        let saving = descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Saving…")).firstMatch
        func changed() -> Bool { toggle.value as? String != before }
        for _ in 0..<attempts {
            toggle.coordinate(withNormalizedOffset: .init(dx: 0.9, dy: 0.5)).tap()
            // The write updates the value and removes "Saving…" in one main-actor
            // turn, so the last read catches a save that ends between the first two.
            if waitUntil(timeout: 5, { changed() || saving.exists || changed() }) {
                // Accept the value only once the server has stored it.
                return waitUntil(timeout: 15) { !saving.exists && changed() }
            }
            let attachment = XCTAttachment(screenshot: screenshot())
            attachment.name = "synced-setting-tap-dropped"; attachment.lifetime = .keepAlways
            XCTContext.runActivity(named: "Switch tap changed nothing and started no save; tap again") { $0.add(attachment) }
        }
        return false
    }
}
