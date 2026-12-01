import XCTest

/// Drives the session list's native manual reorder: Edit, drag one row's
/// reorder handle above another row, and verify the new order.
///
/// The drag is a system drag session owned by the Simulator's drag daemon,
/// druid. The Simulator stops druid when it is idle under memory pressure
/// (launchd reports JETSAM_REASON_MEMORY_IDLE_EXIT), and the reorder drag is
/// often the first drag on a fresh Simulator. A reorder handle asks druid for
/// a session as soon as druid starts, before druid has connected to the app's
/// window scene. Under CI load druid then creates the session without the
/// scene, exits about a second later, and the drag has no effect (run
/// 46565358157). Start druid first: holding the moving row outside Edit
/// connects druid to the scene without a drag session, a context menu or
/// navigation, provided that row has no context menu actions.
///
/// Three earlier CI failures also shape this helper:
/// - Edit animates the reorder handles into place. Under load, a query made
///   during that transition can read a handle whose activation point is not
///   valid yet, and `isHittable` fails the test ("Failed to determine
///   hittability"). Wait until the handles are inside the window and their
///   frames stop changing, and never ask a handle for `isHittable`.
/// - A synthesized drag can end without moving the row and leave the list
///   displaced: a row stays where the drop happened instead of in its slot.
///   A retry that reuses the drop point measured before that drag can land on
///   the wrong place. Before each attempt, wait for the rows to return to
///   their slots (leave and re-enter Edit if they do not) and measure again.
/// - A drag can move the row on screen while the app never stores the move:
///   `onMove` does not run, no settings write reaches the server, and Done
///   puts the row back. The on-screen order alone is not proof. A move counts
///   only when `committed` confirms the stored order; otherwise leave and
///   re-enter Edit and drag again.
struct SessionReorder {
    let app: XCUIApplication
    /// Session names as they appear in the rows' accessibility labels.
    let moving: String
    let anchor: String

    private var handles: XCUIElementQuery { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Reorder")) }
    private func handle(_ name: String) -> XCUIElement { handles.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch }
    private func row(_ name: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "session-", name)).firstMatch
    }
    private var done: XCUIElement { app.buttons["Done"] }

    /// True when the moving row's handle is above the anchor row's handle.
    var moved: Bool {
        let movingHandle = handle(moving), anchorHandle = handle(anchor)
        return movingHandle.exists && anchorHandle.exists && movingHandle.frame.midY < anchorHandle.frame.midY
    }

    /// Row and handle frames, or nil while any is missing, empty or outside
    /// the window horizontally (a handle that is still sliding in).
    private func frames() -> [CGRect]? {
        let elements = [row(moving), row(anchor), handle(moving), handle(anchor)]
        guard elements.allSatisfy(\.exists) else { return nil }
        let window = app.frame
        let frames = elements.map(\.frame)
        let valid = frames.allSatisfy {
            $0.minX.isFinite && $0.minY.isFinite && $0.width > 0 && $0.height > 0
                && $0.minX >= window.minX && $0.maxX <= window.maxX
        }
        return valid ? frames : nil
    }

    /// A condition that holds once `frames()` returns the same value on two
    /// consecutive polls and that value passes `accept`.
    private func settled(_ accept: @escaping ([CGRect]) -> Bool = { _ in true }) -> () -> Bool {
        var last: [CGRect]?
        return {
            let now = frames()
            defer { last = now }
            guard let now, now == last else { return false }
            return accept(now)
        }
    }

    /// The vertical gap between the two rows when both sit in their slots.
    /// `beginEditing` records it; a displaced row changes it.
    private static func gap(_ frames: [CGRect]) -> CGFloat {
        let (a, b) = (frames[0], frames[1])
        return a.minY < b.minY ? b.minY - a.maxY : a.minY - b.maxY
    }

    /// Tap Edit and wait for settled reorder handles. A tap that the app
    /// does not receive leaves Edit on screen, so tap again in that case.
    /// Returns the resting gap between the rows, or nil.
    func beginEditing() -> CGFloat? {
        var gap: CGFloat?
        for _ in 0..<2 {
            if !done.exists { app.buttons["Edit"].tap() }
            if waitUntil(timeout: 10, settled({ gap = Self.gap($0); return true })) && done.exists { return gap }
        }
        return nil
    }

    private func endEditing() -> Bool {
        if done.exists { done.tap() }
        return waitUntil(timeout: 10) { app.buttons["Edit"].exists && !handles.firstMatch.exists }
    }

    /// The list area between the navigation bar and the bottom toolbar.
    private func visibleBand() -> ClosedRange<CGFloat> {
        app.navigationBars["Sessions"].frame.maxY...(done.frame.minY - 8)
    }

    /// Scroll until the moving handle is fully inside the visible list area.
    private func revealMovingHandle() -> Bool {
        let list = app.collectionViews.firstMatch
        for _ in 0..<8 {
            let band = visibleBand(), frame = handle(moving).frame
            if band.contains(frame.minY) && band.contains(frame.maxY) { return true }
            if frame.minY < band.lowerBound { list.swipeDown(velocity: .slow) } else { list.swipeUp(velocity: .slow) }
            _ = waitUntil(timeout: 5, settled())
        }
        return false
    }

    /// Press the moving handle and drag it above the anchor row's midpoint.
    /// A center-to-center drop can stop exactly on the unchanged-order
    /// threshold, so drop a quarter row above the anchor's midpoint. At
    /// accessibility text sizes the anchor row is partly under the navigation
    /// bar; keep the drop inside the visible list. Coordinates are absolute so
    /// the press does not resolve the handle's hit point again.
    /// Returns nil after the drag, or why no drag was possible.
    private func drag() -> String? {
        let anchorHandle = handle(anchor).frame, anchorRow = row(anchor).frame, source = handle(moving).frame
        let band = visibleBand()
        let targetY = max(band.lowerBound + 12, anchorHandle.midY - anchorRow.height * 0.25)
        guard band.contains(targetY), targetY < anchorHandle.midY else {
            return "No drop point above the anchor row is inside the visible list (list \(band), anchor handle \(anchorHandle), drop y \(targetY))"
        }
        let window = app.frame
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let start = origin.withOffset(.init(dx: source.midX - window.minX, dy: source.midY - window.minY))
        let target = origin.withOffset(.init(dx: anchorHandle.midX - window.minX, dy: targetY - window.minY))
        start.press(forDuration: 1, thenDragTo: target, withVelocity: .slow, thenHoldForDuration: 0.5)
        return nil
    }

    /// Hold the moving row outside Edit so the app starts druid and connects
    /// it to the window scene before the reorder handle asks for a session.
    /// The hold does nothing visible on a row without context menu actions.
    /// Returns false if the hold opened the session instead.
    private func startDragDaemon() -> Bool {
        // Hold the row's title: at accessibility sizes a point in the row's
        // padding is not part of the row's interactive content.
        let title = row(moving).staticTexts[moving]
        guard title.exists else { return false }
        title.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.5)).press(forDuration: 1)
        return waitUntil(timeout: 5) { app.navigationBars["Sessions"].exists && app.buttons["Edit"].exists }
    }

    private func record(_ name: String) {
        XCTContext.runActivity(named: name) { activity in
            let screenshot = XCTAttachment(screenshot: app.screenshot())
            screenshot.name = "reorder-" + name; screenshot.lifetime = .keepAlways; activity.add(screenshot)
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = "reorder-tree-" + name; tree.lifetime = .keepAlways; activity.add(tree)
        }
    }

    /// Enter Edit, drag until the moving row is above the anchor and
    /// `committed` reports the stored order, and stay in Edit. Each attempt
    /// starts from rows at rest and measures the drop point again. Returns
    /// false with an explanation on failure.
    func moveAboveAnchor(attempts: Int = 3, committed: @escaping () -> Bool) -> (Bool, String) {
        guard startDragDaemon() else { return (false, "Holding the moving row's title failed or left the session list") }
        guard var restGap = beginEditing() else { return (false, "Edit did not show settled reorder handles") }
        let stored = { moved && committed() }
        for attempt in 1...attempts {
            let atRest = settled { abs(Self.gap($0) - restGap) < 1 }
            if !waitUntil(timeout: 10, atRest) {
                record("rows-not-at-rest-before-attempt-\(attempt)")
                guard endEditing(), let gap = beginEditing() else { return (stored(), "Could not restart Edit after a displaced drag") }
                restGap = gap
            }
            if stored() { return (true, "") }
            guard revealMovingHandle() else { return (false, "The moving reorder handle stayed outside the visible list") }
            if let problem = drag() { return (false, problem) }
            if waitUntil(timeout: 10, stored) { return (true, "") }
            let shownMoved = moved
            record("drag-attempt-\(attempt)-" + (shownMoved ? "moved-without-commit" : "did-not-move"))
            if shownMoved {
                // The list shows an order the app did not store. Leave Edit so
                // the list shows the stored order again, then start over.
                guard endEditing(), let gap = beginEditing() else { return (stored(), "Could not restart Edit after an uncommitted move") }
                restGap = gap
            }
        }
        return (stored(), "The native drag did not store the new order after \(attempts) attempts")
    }
}
