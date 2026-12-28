# Recent registrations (v1.2.0-rc.1, private candidate)

The panel is supplementary, not a transaction or wallet feature. It starts once
when visible (or once on a browser without IntersectionObserver), has no polling,
and allows a manual refresh at most once per 60 seconds. An expired list is marked
stale; failure clears the list. No local storage or wallet access is used.

## Evidence and scope

- Registry: GL1Names 5.1, Genesis L1 chain 29, deployment block 14091743,
  address and runtime fingerprint from the existing production registry module.
- Filter only `NameRegistered(uint256,string,address,uint256)` at that address,
  using the existing ABI. A new registration and a later re-registration after
  expiry/grace are distinct events; `NameRenewed` and `Transfer` are not registrations.
- GL1X supports the indexed [Ethereum RPC](https://gl1x.com/docs/api) and
  [index status](https://gl1x.com/docs/operations). Require the active EVM range
  to report complete history covering deployment through a recent pinned height,
  no current errors, and a fresh head. The index may be slightly behind the
  live chain; the panel explicitly identifies the covered block and its UTC time.
- The [public source implementation](https://github.com/GenesisL1/gl1x/blob/b6f8a6d937861359bd99258d9f5e1f0cac6ca110/internal/api/ethrpc.go)
  rejects more than 10,000 logs rather than silently returning a truncated set.
  The client caps returned logs at 512 and fails closed on excess or malformed data.
  That source revision was inspected; the deployed binary identity was not verified.
- Confirm chain IDs, canonical block and runtime with the existing Vicky RPC;
  validate topic, ABI layout, name syntax, token ID, log identity and range.
  Sort block/log position descending, deduplicate exact events and reject conflicts.
  Verify each selected event in its successful chain receipt and block, then
  reconfirm the anchor hash. Block timestamps, not registration expiry or index
  timestamps, provide registration times. Links are GL1X canonical transaction URLs.
- All displayed names are text nodes; owner addresses are not returned to the
  presentation layer. No wallet, transactions, signatures, or infrastructure changes.

## Limits

The coverage claim is based on the explorer's indexed range report; it is not an
independent exhaustive scan of the chain. Canonical receipts establish selected
events, not the absence of omitted events if an index is faulty. The UI reports
the exact block through which the list was verified, not a guarantee about a
later block. On lag, stale/incomplete history, inconsistent anchors, invalid
responses, unavailable history or timeout, it shows unavailable rather than a
partial definitive list. The 25-second overall deadline, response limit and
maximum two concurrent requests prevent indefinite retries. A full 5-record
refresh takes at most 19 primary read requests, plus browser CORS preflights;
there is no fallback scan or automatic retry. Review provider capacity if usage
or event count grows.

The source repository defaults to Local Anvil; the panel is hidden there.
A production-mode private test copy can use the existing read-only overlay.
The stable production configuration is not changed during this experiment.
