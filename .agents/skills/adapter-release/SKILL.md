---
name: adapter-release
description: Prepare, publish or recover an ACP adapter release.
---

# Release the adapter

Follow the [release guide](../../../docs/releasing.md) and [publish workflow](../../../.github/workflows/publish.yml) for the requested version and commit. Respect existing authorization and repository protections. Preparation alone does not authorize pushing a tag or publishing.

The Registry refresh can change the package without changing the tag. Identify the release by its frozen snapshot, verified tarball and SHA-256. Only release a tested main commit through GitHub Releases. Never move a tag or overwrite a published asset.

Report the GitHub Release URL, artifact match and any installation gaps.
