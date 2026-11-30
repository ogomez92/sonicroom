import SwiftUI

/// The Settings tab: point the app at a SonicRoom instance and tune audio behaviour.
/// The instance URL has no web-client equivalent (the web app is hard-wired to its origin).
struct SettingsView: View {
    @Environment(AppSettings.self) private var settings
    @State private var health: InstanceHealth.Result = .unknown

    var body: some View {
        @Bindable var settings = settings
        NavigationStack {
            Form {
                instanceSection(settings: settings)

                Section("Your name") {
                    TextField("Display name", text: $settings.displayName)
                        .textContentType(.nickname)
                }

                Section {
                    Picker("Output", selection: $settings.preferredOutput) {
                        ForEach(OutputRoute.allCases, id: \.self) { route in
                            Label(LocalizedStringKey(route.label), systemImage: route.systemImage).tag(route)
                        }
                    }
                    Toggle("Hi-fi voice", isOn: $settings.hifiVoice)
                    Toggle("Voice processing", isOn: $settings.voiceProcessing)
                    Toggle("Sound effects", isOn: $settings.soundCues)
                } header: {
                    Text("Audio")
                } footer: {
                    Text("settings.audioFooter")
                }

                Section {
                    HStack {
                        Image(systemName: "mic.fill").foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                        Slider(value: $settings.micGain, in: 0...AppSettings.maxMicGain)
                            .accessibilityLabel("Microphone level")
                            .accessibilityValue("\(Int(settings.micGain * 100)) percent")
                        Image(systemName: "mic.fill").font(.title3).foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                    }
                } header: {
                    Text("Microphone level")
                } footer: {
                    Text("Boost or attenuate your outgoing voice. Center is normal.")
                }

                Section {
                    Picker("Announce activity", selection: $settings.chatAnnounce) {
                        ForEach(ChatAnnounceMode.allCases, id: \.self) { mode in
                            Text(LocalizedStringKey(mode.label)).tag(mode)
                        }
                    }
                } header: {
                    Text("Announcements")
                } footer: {
                    Text("settings.announceFooter")
                }

                Section("Language") {
                    Picker("Language", selection: $settings.appLanguage) {
                        ForEach(AppLanguage.allCases, id: \.self) { language in
                            Text(LocalizedStringKey(language.label)).tag(language)
                        }
                    }
                }

                Section {
                    LabeledContent("Version", value: appVersion)
                }
            }
            .navigationTitle("Settings")
        }
    }

    @ViewBuilder
    private func instanceSection(settings: AppSettings) -> some View {
        @Bindable var settings = settings
        Section {
            TextField("https://your-instance.example.com", text: $settings.instanceURLString)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .textContentType(.URL)
                .onChange(of: settings.instanceURLString) { _, _ in health = .unknown }

            Button {
                Task { await checkConnection() }
            } label: {
                switch health {
                case .checking:
                    HStack { ProgressView(); Text("Checking…") }
                case .reachable(let workers):
                    Label("Reachable · \(workers) media workers", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                case .unreachable(let message):
                    Label("Can't reach it: \(message)", systemImage: "xmark.circle.fill")
                        .foregroundStyle(.red)
                case .unknown:
                    Label("Check connection", systemImage: "antenna.radiowaves.left.and.right")
                }
            }
            .disabled(!settings.isInstanceConfigured || health == .checking)

            if !settings.instanceURLString.isEmpty && !settings.isInstanceConfigured {
                Label("That doesn't look like a valid URL.", systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange)
                    .font(.footnote)
            }
        } header: {
            Text("SonicRoom instance")
        } footer: {
            Text("The server hosting your rooms. Calls, public rooms and chat all use this address.")
        }
    }

    private func checkConnection() async {
        guard let url = settings.instanceURL else { return }
        health = .checking
        health = await InstanceHealth.check(url)
    }

    private var appVersion: String {
        let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        let b = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "\(v) (\(b))"
    }
}
