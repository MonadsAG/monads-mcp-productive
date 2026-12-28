<!-- Mirrored from https://developer.productive.io/guides/delta-sync -- regenerate with `npm run spec:guides` -->

To get only the resources that changed since your last sync, send the `changed_since` parameter with a Unix timestamp in seconds:

`?changed_since=1790748000&page[size]=200`

The response contains all resources updated at or after that time. Deleted resources are included, with `deleted_at` set.

Results always use cursor pagination. Request the `next` URL from `links` until a response comes back without it, as described in [Pagination](guide:pagination)

NOTE: Delta sync is currently supported only on `/services`.

`changed_since` cannot be combined with `filter`, `sort`, `group` or `page[number]`. Invalid requests return a 400 error:

- `changed_since_invalid` - the value is not a Unix timestamp in seconds
- `changed_since_conflict` - sent together with one of the parameters above
- `changed_since_unsupported` - the endpoint does not support delta sync

## Keeping data in sync

1. Read the whole collection once and remember when you started.
2. On the next sync, send that time as `changed_since`, moved back by a few minutes so no change is missed.
3. If `deleted_at` is set, delete the resource on your side. Ignore it if you do not have it.
4. Upsert all other resources by `id`: update the ones you already have and create the ones you do not.

The same resource can be returned more than once, so always match by `id` instead of only inserting.

Use a token whose user can view all budgets and deals, otherwise some deleted services may not be returned.
