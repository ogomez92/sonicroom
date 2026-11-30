import Foundation

struct PublicRoom: Identifiable, Decodable, Hashable {
    let name: String
    let participants: [String]
    var id: String { name }
}

/// Fetches the public-room directory from an instance's `GET /api/public-rooms`.
enum PublicRoomsClient {
    private struct Response: Decodable { let rooms: [PublicRoom] }

    static func fetch(from instanceURL: URL) async -> [PublicRoom] {
        let url = instanceURL.appending(path: "api/public-rooms")
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return [] }
            return try JSONDecoder().decode(Response.self, from: data).rooms
        } catch {
            return []
        }
    }
}
