import SwiftUI

/// Knock-to-join prompt shown to participants of a public room. Admission is collective —
/// any participant may allow or deny.
struct JoinRequestBanner: View {
    let request: JoinRequest
    let session: RoomSession

    var body: some View {
        VStack(spacing: 10) {
            Label("\(request.displayName) wants to join", systemImage: "hand.raised.fill")
                .font(.headline)
            HStack(spacing: 12) {
                Button("Deny", role: .destructive) {
                    session.decideJoinRequest(request.id, allow: false)
                }
                .buttonStyle(.bordered)
                Button("Let in") {
                    session.decideJoinRequest(request.id, allow: true)
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding()
        .background(.regularMaterial, in: .rect(cornerRadius: 16))
        .shadow(radius: 8)
        .padding()
        .transition(.move(edge: .top).combined(with: .opacity))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isModal)
    }
}
