---
sidebar_position: 3
---

# Real-World Patterns

All tables live under `database.tables`. The examples below show where to put ownership and how to apply it. Use `client.table('name')`; the tenant is not part of the route.

## Personal Productivity App

Store notes and tasks in tables with an `ownerId`. Require sign-in to create records, stamp ownership in the insert hook, and preserve it in the update hook. The same owner rule should govern reads, edits, and deletes. Start with the [owner-scoped example](/docs/why-flarebase/data-isolation#scope-reads-and-writes-to-the-same-owner).

## B2B Workspace App

Store `workspaceId` on documents and tasks. Check verified workspace membership when reading a row and require the appropriate role to edit or delete it. Verify the destination on insert; do not allow an ordinary update to change `workspaceId`. Put a membership transfer or administrative action in a trusted function with explicit authorization.

## Social Feed

Store `authorId` on posts and distinguish draft from published content. Allow public reads only on published rows. Stamp authorship on insert and preserve it on update. Keep moderation or publication transitions in an explicitly authorized operation.

## Marketplace

Distinguish public listings from private orders. Listings can be eligible for public reads based on publication status; orders should be visible only to the relevant buyer, seller, or trusted operator. Calculate sensitive fields such as totals and order state on the server. Index orders by the fields the buyer or seller uses to query them.

## Chat and Multiplayer

Persist history you need to query later in a table with a `channelId` and verified membership rules. Use [Room](/docs/room) for server-authoritative live state, actions, and presence. Configure Room access independently from table access; joining one is not authorization to the other.

## Before Shipping

- Test with at least two owners or workspaces, not just an administrator.
- Exercise membership and ownership rules without client-side filters as well as with them.
- Grant trusted integrations only the table scopes they need.
- Keep large binaries in Storage rather than in the business tables.
