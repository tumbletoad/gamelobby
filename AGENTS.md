# GameLobby

Read [the vision](VISION.md) and [the project status](README.md) first. Use English throughout. Keep changes confined to this repository. Only include original or licensed assets with clear provenance. Keep personal information, credentials and deployment settings out of commits.

Keep the SDK independent of individual game rules. Validate all messages at trust boundaries. Test the invitation, readiness, finish and return paths in separate browser contexts. Document protocol changes with the games that exercise them.

For a game integration, start at [the SDK entry points](sdk/README.md). Check the manifest schema, TypeScript interfaces and running example in Arena against the target checkout. Keep the game independent of GameLobby's internal room messages. Use the package checker before launching trusted host code.
