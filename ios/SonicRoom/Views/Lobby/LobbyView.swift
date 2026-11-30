import SwiftUI

/// The lobby: pick a name and room, browse public rooms, and join.
struct LobbyView: View {
    @Environment(AppSettings.self) private var settings

    @State private var makePublic = false
    @State private var joinWithoutMic = false
    @State private var publicRooms: [PublicRoom] = []
    @State private var session: RoomSession?
    @State private var micMonitor = MicLevelMonitor()

    private let pollInterval: Duration = .seconds(5)

    private var canJoin: Bool {
        settings.isInstanceConfigured
            && !settings.lastRoomName.trimmingCharacters(in: .whitespaces).isEmpty
            && !settings.displayName.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var body: some View {
        @Bindable var settings = settings
        NavigationStack {
            Form {
                if !settings.isInstanceConfigured {
                    Section {
                        Label("Set your SonicRoom instance in the Settings tab first.",
                              systemImage: "server.rack")
                            .foregroundStyle(.secondary)
                    }
                }

                Section("Your name") {
                    TextField("Display name", text: $settings.displayName)
                        .textContentType(.nickname)
                }

                Section("Room") {
                    TextField("Room name", text: $settings.lastRoomName)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: settings.lastRoomName) { _, new in
                            let filtered = new.filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }
                            if filtered != new { settings.lastRoomName = filtered }
                        }
                    Toggle("Make this room public", isOn: $makePublic)
                    Toggle("Join without a microphone", isOn: $joinWithoutMic)
                }

                if settings.isInstanceConfigured && !joinWithoutMic {
                    MicPreviewSection(monitor: micMonitor)
                }

                if settings.isInstanceConfigured {
                    Section("Public rooms") {
                        if publicRooms.isEmpty {
                            Text("No public rooms right now.")
                                .foregroundStyle(.secondary)
                                .font(.callout)
                        } else {
                            ForEach(publicRooms) { room in
                                Button {
                                    settings.lastRoomName = room.name
                                    makePublic = true
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(verbatim: room.name).font(.headline).foregroundStyle(.primary)
                                        Group {
                                            if room.participants.isEmpty {
                                                Text("Empty")
                                            } else {
                                                Text(verbatim: room.participants.joined(separator: ", "))
                                            }
                                        }
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                }

                Section {
                    Button {
                        joinRoom()
                    } label: {
                        Label("Join room", systemImage: "phone.fill")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canJoin)
                    .listRowInsets(EdgeInsets())
                    .listRowBackground(Color.clear)
                }
            }
            .navigationTitle("SonicRoom")
            .fullScreenCover(item: $session) { session in
                RoomView(session: session) { self.session = nil }
            }
            .task(id: settings.instanceURLString) { await pollPublicRooms() }
            .task { autoJoinForTestingIfNeeded() }
        }
    }

    /// DEBUG-only: lets a test harness drive a real join via the `SONICROOM_TEST_ROOM`
    /// launch environment variable. Compiled out of release builds.
    private func autoJoinForTestingIfNeeded() {
        #if DEBUG
        // Fire at most once per launch so hanging up returns to the lobby instead of rejoining.
        guard !DebugAutoJoin.fired else { return }
        let env = ProcessInfo.processInfo.environment
        guard let room = env["SONICROOM_TEST_ROOM"] else { return }
        DebugAutoJoin.fired = true
        if let instance = env["SONICROOM_TEST_INSTANCE"] { settings.instanceURLString = instance }
        if let hifi = env["SONICROOM_TEST_HIFI"] { settings.hifiVoice = hifi == "1" }
        if settings.displayName.isEmpty { settings.displayName = "iPhone Tester" }
        guard session == nil, settings.isInstanceConfigured else { return }
        settings.lastRoomName = room
        joinRoom()
        #endif
    }

    private func joinRoom() {
        micMonitor.stop()  // release the lobby's audio session before the call claims it
        let session = RoomSession(
            roomName: settings.lastRoomName.trimmingCharacters(in: .whitespaces),
            isPublic: makePublic,
            wantsMic: !joinWithoutMic,
            settings: settings)
        self.session = session
    }

    private func pollPublicRooms() async {
        guard let url = settings.instanceURL else { return }
        while !Task.isCancelled {
            publicRooms = await PublicRoomsClient.fetch(from: url)
            try? await Task.sleep(for: pollInterval)
        }
    }
}

extension RoomSession: Identifiable {
    nonisolated var id: ObjectIdentifier { ObjectIdentifier(self) }
}

#if DEBUG
/// Ensures the test auto-join fires only once per process.
@MainActor private enum DebugAutoJoin {
    static var fired = false
}
#endif
