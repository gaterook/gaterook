// Reads a browser's Safe Storage password from the macOS keychain, for importing its cookies into the browsers of
// task runs (docs/coding-agents.md §6.8). A helper of its own: macOS asks the person whether "gaterook-browser-key"
// may use the item, and an "Always Allow" trusts this helper only, never the shared /usr/bin/security tool or the
// unlock helper's identity. It reads the fixed items of the browsers GateRook imports from and nothing else.
// The request arrives on standard input: {"service": "Chrome Safe Storage"}.
import Foundation
import Security

private let services: Set<String> = [
    "Chrome Safe Storage", "Microsoft Edge Safe Storage", "Brave Safe Storage", "Chromium Safe Storage",
]
private let maximumRequestBytes = 1024

private struct Failure: Error {
    let code: String
    init(_ code: String) { self.code = code }
}

private func reply(_ value: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    data.append(0x0a)
    FileHandle.standardOutput.write(data)
    data.resetBytes(in: 0..<data.count)
}

private func request() throws -> [String: Any] {
    var bytes = Data()
    while let part = try FileHandle.standardInput.read(upToCount: maximumRequestBytes + 1 - bytes.count), !part.isEmpty {
        bytes.append(part)
        if bytes.count > maximumRequestBytes { throw Failure("invalid-request") }
    }
    guard let value = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
        throw Failure("invalid-request")
    }
    return value
}

private func password(_ service: String) throws -> String {
    // The browsers keep the item in the file-based login keychain.
    let lookup: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                 kSecAttrService as String: service,
                                 kSecReturnData as String: true,
                                 kSecMatchLimit as String: kSecMatchLimitOne,
                                 kSecUseDataProtectionKeychain as String: false]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &result)
    switch status {
    case errSecSuccess: break
    case errSecItemNotFound: throw Failure("missing")
    case errSecUserCanceled: throw Failure("cancelled")
    case errSecAuthFailed, errSecInteractionNotAllowed, errSecInteractionRequired: throw Failure("denied")
    default: throw Failure("failed")
    }
    guard let data = result as? Data, let text = String(data: data, encoding: .utf8), !text.isEmpty, text.utf8.count <= 256 else {
        throw Failure("failed")
    }
    return text
}

do {
    let input = try request()
    guard let service = input["service"] as? String, services.contains(service) else { throw Failure("invalid-request") }
    reply(["ok": true, "password": try password(service)])
} catch let failure as Failure {
    reply(["ok": false, "error": failure.code])
} catch {
    // Never print native errors: descriptions can include keychain data.
    reply(["ok": false, "error": "invalid-request"])
}
