# Companion Agent as the LAN boundary

Wincontainer's API is loopback-only and bound to the signed-in Windows user's session, DPAPI-protected configuration store, and WSLC runtime, while the Console needs to administer several PCs safely over the network. Each Remote Device therefore runs a per-user Companion Agent as the sole LAN-facing endpoint: it terminates HTTPS and Device Token authentication and forwards only the native API surface to Wincontainer's loopback API, leaving Wincontainer itself unmodified and hidden from the network. Directly exposing Wincontainer's own HTTP listener was rejected because it would widen the attack surface and still could not serve the user-scoped features; Device-Local Features remain available only on the Local Device until a later extension.

## Considered Options

- **Direct Wincontainer HTTPS/token listener**: reuses Wincontainer's built-in remote mode with no extra software, but exposes its unauthenticated-to-TLS API directly on the LAN, requires per-device token/certificate setup in Wincontainer, and still leaves the config store, runtime stats, and folder browsing unreachable on Remote Devices.
- **Companion Agent (chosen)**: one per-user component terminates TLS and token auth, keeps Wincontainer loopback-only, and gives a place to add Device-Local Features later without changing Wincontainer.
