# Changelog

## 0.4.0 — Rename to Culva

- Install `@culva/local-proxy` instead of `@spmos/local-proxy`. The `spm` and `spm-local-proxy` commands are now `culva` and `culva-local-proxy`.
- Rename the `SPM_` prefix to `CULVA_` for `CONFIG_HOME`, `API_KEY`, `USER_PARTITION`, `LOCAL_PROVIDER_API_KEY`, and `LOCAL_PROXY_TOKEN` in shell and service environments.
- The default directory changes from `~/.config/spm` to `~/.config/culva`, and the top-level `spm` configuration key becomes `culva`. The CLI can still read the old file; setup writes the new format without modifying the old file at its default location.
