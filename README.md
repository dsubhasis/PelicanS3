# Pelican for macOS

A native Mac app for browsing data in [Pelican](https://pelicanplatform.org) federations such as the
[OSDF](https://osg-htc.org/services/osdf), downloading it, and copying it to S3-compatible storage.

- **Browse** public namespaces with no account, and token-protected namespaces after logging in.
- **Log in** with the OAuth *device flow*: the app shows a code, you approve it in your browser, and
  the app does the rest. No passwords are typed into the app.
- **Download** files straight to `~/Downloads`, streamed to disk (large files are fine).
- **Send to S3**: copy a folder (recursively) or selected files to Amazon S3, NRP Nautilus Ceph,
  MinIO, Wasabi, Cloudflare R2 or any other S3-compatible store. Large files go up in parallel parts.
- **Bookmarks** for the namespaces you use, in any Pelican federation (`osdf:///…` or `pelican://host/…`).
- Secrets (login tokens and S3 keys) live in the **macOS Keychain**, never in plain files.

The file browser itself is the official [`@pelicanplatform/components`](https://github.com/PelicanPlatform/web-client)
React component. This app wraps it in a small native shell ([Tauri](https://tauri.app)) and adds
native login, downloads and transfers.

> This is a community project. It is not an official release of the Pelican Project.

## Install

1. Download the latest `Pelican_<version>_universal.dmg` from the
   [Releases](../../releases) page. It runs on Apple Silicon and Intel Macs with macOS 12 or later.
2. Open the DMG and drag **Pelican** into **Applications**.
3. If the build you downloaded is not notarized, macOS will say it "can't be opened". Either
   right-click the app → **Open** → **Open**, or run once:
   ```bash
   xattr -dr com.apple.quarantine /Applications/Pelican.app
   ```

## Using it

### Browsing
The sidebar starts with a few public OSDF namespaces. To add your own, paste a URL into the box at
the bottom of the sidebar and click **Add bookmark**:

| You type | Means |
|---|---|
| `osdf:///ospool/uc-shared/public` | a namespace in the OSDF federation (`osg-htc.org`) |
| `pelican://my-federation.example.org/my/namespace` | a namespace in any other Pelican federation |

Hover over a bookmark to remove it.

### Logging in to a protected namespace
Open the namespace and click **Login**. The app shows a short code and opens the namespace's issuer
in your browser. Sign in there and approve the code; the app picks up the token by itself.

- The namespace's issuer has to allow the OAuth device flow. Pelican's built-in issuer does, using
  its pre-registered public client `pelican-public-client`.
- If the issuer hands out refresh tokens, the app keeps one in the Keychain and logs you back in
  silently next time. If not, you log in again once the access token expires.
- **Log out** (top right) removes the token from the app and the Keychain.

### Sending to S3
1. In the sidebar, click **+** next to **S3 destinations**.
2. Pick a provider (or *Other S3-compatible*), then fill in the bucket, an optional folder inside it,
   and the access and secret keys. **Save & test** checks that the keys can list the bucket.
3. Open the Pelican folder you want to copy and click **Send to…**. Choose the destination, tick the
   items to send (folders are copied recursively) and click **Send**.

Files land at `s3://<bucket>/<folder>/<name of the Pelican folder>/…`, keeping the folder layout.
Existing objects with the same key are overwritten. Data streams from Pelican to S3 through your
Mac without being written to disk.

## Building from source

Requirements: macOS 12+, [Rust](https://rustup.rs) (stable), Node.js 20+, and the Xcode Command Line
Tools (`xcode-select --install`).

```bash
git clone <this repository>
cd pelican-mac
npm install
npm run tauri dev
```

To build the app and the DMG:

```bash
npm run tauri build
```

The output is in `src-tauri/target/release/bundle/{macos,dmg}/`. For a universal (Apple Silicon and
Intel) build, add both Rust targets once and build with `--target`:

```bash
rustup target add x86_64-apple-darwin aarch64-apple-darwin
```

```bash
npm run tauri build -- --target universal-apple-darwin
```

If linking fails with *"You have not agreed to the Xcode license agreements"*, either accept it
(`sudo xcodebuild -license`) or build against the Command Line Tools instead:

```bash
DEVELOPER_DIR=/Library/Developer/CommandLineTools npm run tauri build
```

### Releases
Pushing a tag like `v0.2.0` runs [`.github/workflows/release.yml`](.github/workflows/release.yml),
which builds a universal DMG and attaches it to a draft GitHub release. If the repository has the
Apple signing secrets listed in that file, the build is signed and notarized; otherwise it is
ad-hoc signed and users need the `xattr` step above.

## How it works

| Piece | Where | Why |
|---|---|---|
| File browser, federation discovery, listing | `@pelicanplatform/components`, `@pelicanplatform/web-client` | Reuse the official client instead of re-implementing Pelican's protocol |
| Device-flow login | `src-tauri/src/auth.rs`, `src/DeviceLogin.tsx` | Pelican issuers send no CORS headers on their device and token endpoints, so the web view can't call them. Rust does, and the token is handed to web-client's session store (`src/pelican.ts`) |
| Downloads | `src-tauri/src/download.rs` | The web view can't save `blob:` URLs, so the app streams the object to disk natively |
| S3 transfers | `src-tauri/src/s3.rs`, `src/Send.tsx` | Streams from the Pelican cache to S3: a single PUT up to 16 MB, otherwise 16 MB multipart with 4 parts in flight. Uses path-style URLs, which every S3-compatible store accepts |

The web view only talks to the Rust side through the commands registered in `src-tauri/src/lib.rs`.

## Known limits
- Access tokens are not refreshed in the middle of a long S3 transfer. If the issuer's tokens are
  short-lived and it gives no refresh token, a very long copy from a protected namespace can stop
  partway. Send in smaller batches, or log in again and re-send (existing objects are overwritten).
- Sending goes one file at a time (large files are split into parallel parts).
- macOS only. The code is mostly portable, but Keychain storage and packaging have only been set up
  for macOS.

## Contributing
Issues and pull requests are welcome. Before opening a PR, please run:

```bash
npm run build
```

```bash
cd src-tauri && cargo clippy -- -D warnings
```

## License
[Apache License 2.0](LICENSE), the same license as Pelican's web-client.
