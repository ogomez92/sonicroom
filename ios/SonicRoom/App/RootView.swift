import SwiftUI

/// Top-level tabs: the lobby (where you join rooms) and settings (instance + audio).
/// The chosen UI language is applied here via `environment(\.locale)`, so switching it in
/// Settings re-renders the whole tree in place — no restart, even during a call.
struct RootView: View {
    @Environment(AppSettings.self) private var settings

    var body: some View {
        TabView {
            Tab("Rooms", systemImage: "person.2.wave.2.fill") {
                LobbyView()
            }
            Tab("Settings", systemImage: "gearshape.fill") {
                SettingsView()
            }
        }
        .environment(\.locale, settings.locale)
    }
}
