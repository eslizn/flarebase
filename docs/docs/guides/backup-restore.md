---
sidebar_position: 5
---

# Deployment Data Recovery

FlareBase does not provide a framework-level backup, restore, table export, or cross-provider migration command. The deployment operator owns backups and disaster recovery. Seed files and record imports are not backups.

## Plan recovery

- Inventory the database, object storage, persistent volumes, configuration, and secrets for each deployment.
- Use the platform's data-protection tools and check which resources each snapshot covers. If taking a filesystem snapshot, stop writes or use a storage-level snapshot with an appropriate consistency guarantee.
- Protect recovery copies as production data. Keep secrets encrypted and separate from ordinary exports and logs.
- Test recovery on an isolated deployment. Verify the recovered rows, objects, and permissions before routing traffic there.
- Do not restore old FlareBase resources into a new Lean Core deployment. Recreating a deployment in place should reuse its own registered resources or marked volume; it is not a backup restore.

A provider change is not a migration. The CLI does not automatically copy data between providers.
