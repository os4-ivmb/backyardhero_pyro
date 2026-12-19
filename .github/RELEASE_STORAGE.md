# Release storage and Cloudflare R2

The desktop and firmware publication jobs share one storage setting. Keep the public
URLs at `https://backyard-hero.com/download/`. GitHub Actions writes binaries to
the S3 API. A Cloud Connector rule serves those same paths from R2. Clients never
follow a redirect. The website, wiki, Electron updater and Pi verifier use the
same URLs as before.

| Actions secret `DOWNLOAD_STORAGE` | Versioned binaries | Signed snapshots, JSON indexes, latest feeds and updater YAML |
| --- | --- | --- |
| Unset or `ssh` | Existing SSH origin | Existing SSH origin |
| `mirror` | R2 and SSH origin | Existing SSH origin |
| `r2` | R2 only | Existing SSH origin |

R2 receives Windows EXEs, Mac DMGs and update ZIPs, blockmaps, and the four
versioned BIN files for each receiver, dongle and Omni release. The independently
maintained `/download/firmware/up.apk` remains on the site. Keep the SSH credentials
and the current signing key in all modes. Manual builds do not publish.

## Prepare the bucket and GitHub

1. Use an R2 Standard bucket with the default jurisdiction. [Cloud Connector
   for R2](https://developers.cloudflare.com/rules/cloud-connector/providers/)
   requires a public custom domain in the same zone, e.g.
   `download.backyard-hero.com`. The public domain serves the **entire bucket**.
   Check for unrelated private data before connecting it. Leave the development
   `r2.dev` URL disabled. Avoid lifecycle rules that expire published releases.
2. Create [R2 S3 credentials](https://developers.cloudflare.com/r2/api/tokens/)
   with Object Read & Write limited to that bucket. Use a separate temporary
   credential for the migration if possible. Keep both outside source control.
3. In **Settings → Secrets and variables → Actions → Secrets**, create repository
   secrets for `R2_ACCOUNT_ID` (32-character Cloudflare account ID), `R2_BUCKET`
   (bucket name), `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. Use the S3
   credentials for the last two. Leave the download base URLs unchanged.
   Release tags must include the updated workflows.
4. When the bucket is ready, set the repository secret `DOWNLOAD_STORAGE` to
   `mirror`. In both R2 modes any upload or verification failure stops promotion.
   There is no automatic fallback. Wait for any old SSH-only publishing job
   to finish before taking the inventory. Avoid overlapping the migration job
   with a release. They share the same Actions concurrency group.

## Copy the current releases from GitHub Actions

After the workflow reaches `main`, run **Actions → Copy current downloads to R2
→ Run workflow** on `main`. It uses only the R2 credentials. It downloads the
current desktop and three firmware releases from the original public URLs,
verifies the signed records and file hashes, and copies them to R2 along with
available desktop blockmaps. Blockmaps are auxiliary files outside the signed
records. The job leaves all feeds, tags and existing objects untouched.

Test the current files at `https://download.backyard-hero.com/download/...`.
The first `download` is the bucket domain and the second is part of the key.
This job only copies current releases. Complete the historical inventory below
before routing every version to R2.

## Copy and verify historical downloads

Use the live production `download/` directory or a complete read-only copy. The
website source checkout lacks the CI-managed releases. Keep an offline copy.
Run from the repository root with Node 22, using the real directory path.

```sh
npm ci --prefix .github/scripts --ignore-scripts --no-audit
downloads=/path/to/production/download
node .github/scripts/migrate-downloads.cjs "$downloads" --dry-run
```

Check the inventory, total size and current versions against the live release
records. All four product directories must contain binaries. Export the four
`R2_*` settings above in the migration process with a secret manager. The
following commands upload any missing objects and independently verify the
bucket. The command never deletes a source file or replaces a different object.

```sh
node .github/scripts/migrate-downloads.cjs "$downloads" --apply
node .github/scripts/migrate-downloads.cjs "$downloads" --verify
```

The key includes `download/` with no initial slash. Use literal spaces in object
names. Every mode except the inventory compares current files against the live
signed feeds first. Refresh a stale copy if the check fails. Uploads use
conditional creation and a read-back SHA-256 check. If a key already exists
with different bytes, stop and investigate before routing
traffic. Repeating a run with identical files is safe.

## Route and check downloads

In [Cloud Connector](https://developers.cloudflare.com/rules/cloud-connector/create-dashboard/),
select R2, the bucket and its custom domain. Use this custom filter on the
proxied `backyard-hero.com` zone. Preserve the complete request path.

```text
(http.host eq "backyard-hero.com" and http.request.method in {"GET" "HEAD"} and (
  http.request.uri.path strict wildcard "/download/desktop/*.exe" or
  http.request.uri.path strict wildcard "/download/desktop/*.dmg" or
  http.request.uri.path strict wildcard "/download/desktop/*.zip" or
  http.request.uri.path strict wildcard "/download/desktop/*.blockmap" or
  http.request.uri.path strict wildcard "/download/firmware/receiver/os4_receiver_v*.bin" or
  http.request.uri.path strict wildcard "/download/firmware/dongle/os4_dongle_v*.bin" or
  http.request.uri.path strict wildcard "/download/firmware/omni/byh_omni_v*.bin"
))
```

Cache only the versioned binaries long-term. Revalidate feeds and indexes.
Check the matching rule with Cloudflare Trace. Purge the specific test URLs to
exclude old cache hits. Confirm that downloads reach R2 without hitting the
SSH origin. Compare the production URLs to the original files.

```sh
node .github/scripts/migrate-downloads.cjs "$downloads" --verify-public
```

Test a desktop byte-range request with a current installer URL. Expect HTTP
206 and the requested Content-Range.

```sh
installer="$(curl -fsS https://backyard-hero.com/download/desktop/manifest.json | jq -r '.platforms["win-x64"].link')"
curl -fsS -D - -o /dev/null --range 0-1023 --max-filesize 1024 "$installer"
```

Test a real updater and a firmware download before setting the `DOWNLOAD_STORAGE`
secret to `r2`. Confirm the next tagged release succeeds and its new binaries
are absent from the SSH origin.
Retain the old files until the cutover has been verified. No workflow prunes
the origin.

## Recovery

While mirroring, disable the rule and switch back to `ssh` if needed. After
R2-only releases, first restore any missing binaries from R2 to the origin and
check their signed digests before disabling the rule. Changing the secret
alone only changes future writes. For a failed promotion, fix routing or
credentials and rerun the failed job with the original artifacts. Never replace
a versioned file with different bytes or reuse an old release tag.
