import Foundation

/// Probes a SonicRoom instance's `GET /health` so the user can confirm the URL is right
/// before trying to join.
enum InstanceHealth {
    enum Result: Equatable {
        case unknown
        case checking
        case reachable(workers: Int)
        case unreachable(String)
    }

    private struct HealthResponse: Decodable {
        let status: String
        let workers: Int
    }

    static func check(_ instanceURL: URL) async -> Result {
        let url = instanceURL.appending(path: "health")
        do {
            var request = URLRequest(url: url)
            request.timeoutInterval = 8
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .unreachable("No response")
            }
            guard http.statusCode == 200 else {
                return .unreachable("Server returned \(http.statusCode)")
            }
            let health = try JSONDecoder().decode(HealthResponse.self, from: data)
            return .reachable(workers: health.workers)
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }
}
