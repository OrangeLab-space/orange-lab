# RustFS migration

Move buckets from one RustFS instance to another with rclone. The copy goes
through the S3 API, so the two instances can use different disk layouts: a
single node with one data directory, or a multi-node cluster that stores
erasure-coded shards.

This is a one-time move, not replication. Stop the writers first, copy once,
then switch consumers to the new endpoint.

## Before you start

- The source instance is running and its S3 endpoint is reachable.
- The target instance is deployed and its S3 endpoint is reachable.
- The target has room for every bucket plus the growth expected before the old
  instance is removed. A multi-node target stores erasure-coded shards, so its
  usable capacity is lower than the raw sum of its disks.
- rclone is installed on the machine running the copy.
- You have credentials for both instances. The root user is fine for a one-off
  move.

## 1. Stop the writers

The copy is only a snapshot if nothing writes to it. Stop the writers first,
so a single pass is enough:

- **Longhorn backups**: `pulumi config set longhorn:backupEnabled false`, then
  `pulumi up`. Let a backup that is already running finish.
- **Pulumi state backups**: if you run the cron job from
  [Pulumi backend and state](./pulumi.md#backing-up), disable it.
- **Applications**: anything that writes to the buckets being moved.

Leave the source instance running — the copy reads from it.

## 2. Configure rclone

Run `rclone config` and create two S3 remotes, one for each endpoint:

| Setting            | Value                   |
| ------------------ | ----------------------- |
| Provider           | `Other`                 |
| Endpoint           | `https://<s3-endpoint>` |
| Access key ID      | RustFS user             |
| Secret access key  | RustFS password         |
| `force_path_style` | `true`                  |

`force_path_style` is required: RustFS serves buckets as path segments, not as
virtual hosts.

Check that both work:

```sh
rclone lsd source:
rclone lsd target:
```

## 3. Copy

Copy one bucket at a time, starting with a small one to validate the
credentials and the endpoint:

```sh
rclone copy source:<bucket> target:<bucket>
```

`copy` never deletes from the target, which is what you want on a fresh
instance. List the buckets with `rclone lsf source:` and repeat for each.

If the copying user cannot create buckets, create them first with the root
user: `rclone mkdir target:<bucket>`.

## 4. Verify

```sh
rclone check --size-only source:<bucket> target:<bucket>
```

`--size-only` compares object names and sizes. RustFS multipart uploads do not
expose a checksum rclone can verify, so a hash comparison cannot confirm large
objects.

## 5. Cut over

- **Longhorn**: repoint the backup target at the new instance and `pulumi up`.
  The target URL (`s3://backup-longhorn@lab/`) and bucket name stay the same;
  Pulumi recreates the credential secret for the new endpoint. Confirm the
  migrated backups are listed in the Longhorn UI.
- **Pulumi**: update the `rc` alias used by
  [`scripts/pulumi-state-backup.sh`](../scripts/pulumi-state-backup.sh) to the
  new endpoint and credentials.
- **Applications**: update endpoint, credentials and bucket name.

Keep the old instance and its data until the checks in the next step pass.

## 6. Re-enable backups

1. `pulumi config set longhorn:backupEnabled true` and `pulumi up`.
2. Run one backup and restore a volume from it.
3. Run [`scripts/pulumi-state-backup.sh`](../scripts/pulumi-state-backup.sh)
   once against the new endpoint.
4. Remove the old instance and its data.

## Notes

- Keep bucket names and object paths unchanged. Longhorn backup metadata
  refers to `s3://<bucket>@<region>/<path>/`, so a rename breaks restores.
- Do not copy data directories between instances by hand. A multi-node
  instance stores erasure-coded shards, and only the S3 API can read or write
  them.

## References

- [RustFS component](../components/storage/rustfs/rustfs.md)
- [Backup and restore](./backup.md)
- [Pulumi backend and state](./pulumi.md)
- [Proxmox VE node](./proxmox-node.md)
