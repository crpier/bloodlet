This repository is public. Before merging or publishing, review all outgoing
commits and tracked files for credentials, personal signing pins, device IDs,
private endpoints, local paths and real diagnostic exports. Keep deployment
settings and delivery automation outside Git.

For Android debug updates, follow `android/README.md` and use
`android/bin/phone-update` with an independently trusted certificate pin.
Never distribute raw Gradle output as an update. Stop on signer mismatch.
