import SwiftUI

/// In-room text chat with a single timeline of messages and system events.
struct ChatView: View {
    @Bindable var session: RoomSession
    @State private var draft = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 10) {
                            ForEach(session.messages) { message in
                                ChatRow(message: message).id(message.id)
                            }
                        }
                        .padding()
                    }
                    .onChange(of: session.messages.count) { _, _ in
                        if let last = session.messages.last {
                            withAnimation { proxy.scrollTo(last.id, anchor: .bottom) }
                        }
                    }
                }
                Divider()
                HStack {
                    TextField("Message", text: $draft)
                        .textFieldStyle(.roundedBorder)
                        .submitLabel(.send)
                        .onSubmit(send)
                    Button("Send", systemImage: "arrow.up.circle.fill", action: send)
                        .labelStyle(.iconOnly)
                        .font(.title2)
                        .disabled(draft.trimmingCharacters(in: .whitespaces).isEmpty)
                }
                .padding()
            }
            .navigationTitle("Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func send() {
        session.sendChat(draft)
        draft = ""
    }
}

private struct ChatRow: View {
    let message: ChatMessage

    var body: some View {
        switch message.kind {
        case .system, .join, .leave:
            Text(message.text)
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .center)
        case .message:
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(message.sender).font(.caption.bold()).foregroundStyle(.secondary)
                    Text(message.timestamp, format: .relative(presentation: .named))
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
                Text(message.text).font(.body)
            }
            .accessibilityElement(children: .combine)
        }
    }
}
