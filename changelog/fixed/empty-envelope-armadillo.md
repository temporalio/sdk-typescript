Loading a client config file that has no `[profile.*]` tables, such as an empty `temporal.toml`, no longer throws a `TypeError`; it is treated as having no profiles, as in Core and the Go SDK.
