# Playtest boundaries

Run this build with friends you trust. A room code is a bearer invitation. Anyone who can reach the service can create a room. Rooms and scores live in memory. The host can falsify outcomes. Do not use the results for rankings, rewards or payments.

The build copies one local Arena package. Review both checkouts before building. Build scripts run with your permissions. There is no upload endpoint or general-purpose game loader.

The browser embeds Arena with scripts and pointer lock in an opaque sandbox. The parent gives it a dedicated message port for one round. The game gets player names, temporary IDs and teams. It has no need for the room code. The server checks identity, phase, message size and authority. Play with a nickname.

This is defense in depth for a known game. It does not certify third-party code or provide complete resource or network isolation. Do not replace Arena with untrusted builds. Before allowing submissions, require isolated build workers, immutable versioned artifacts, separate serving sites, reviewed permissions, resource controls and a way to suspend a build.

Use loopback for local testing. LAN mode serves plain HTTP on all IPv4 interfaces. Use it only on a trusted network. For remote play use a private network or an access-controlled HTTPS reverse proxy that supports WebSocket upgrades and preserves the Host header. Keep the Node port behind the proxy. The game does not need inbound connections to guest computers.
