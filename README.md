# @telecrypt-io/storage

End-to-end encrypted single-room Matrix vault SDK for TeleCrypt / Encryption Solutions.

## Storage model

Each vault is one encrypted Matrix room (`m.megolm.v1.aes-sha2` with `org.matrix.msc3088.purpose` / `org.matrix.msc3089.data_tree`). Files are stored as encrypted `m.file` attachments whose encrypted metadata carries clean relative POSIX paths (`io.telecrypt.path`), making vaults 100% interoperable between Storage Web and TeleCrypt's standalone pure-Rust CLI.

- Mandatory first-use Decryption Key Safe setup (`storage.keySafe`) and signed-device isolation (`OnlySignedDevicesIsolationMode`).
- Synchronous owner-only physical media deletion before Matrix event redaction.
- 128 MiB per-file limit, native Matrix power levels (Viewer, Editor, Owner), and native bans with outbound Megolm session rotation on member removal.
