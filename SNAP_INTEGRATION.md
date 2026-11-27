# Private MetaMask Snap preview

The preview at `http://127.0.0.1:8000/metamask.html` uses MetaMask Flask to connect to `local:http://127.0.0.1:8080` at version `0.1.0`. **Refresh connection status** reads the Snap connection and status reported for this site. An empty result cannot establish the outcome of a previous request.

## Installation and recovery

- Installation starts only from an explicit button activation. An exclusive Web Lock keeps tabs in the same origin and storage partition from overlapping requests. A contending click returns without queueing another installation.
- Before sending the request, the page writes and reads back one opaque attempt identifier in this site's local storage. It stores no wallet addresses, account information, or provider response data. Installation is blocked if the lock or storage is unavailable. Read-only status checks remain available.
- For a request it started, the page clears the record after Flask reports a rejection with code `4001`, or after a valid installation response and a separate status read confirm the enabled, unblocked Snap at the expected version. A slow request, provider ambiguity, an empty read, a reload, or closing the tab leaves the record in place. Failures without a confirmed outcome also leave the record in place.
- If the outcome is uncertain, open the same MetaMask Flask profile. Keep the record while the outcome is unknown. After you verify that the earlier request finished or was dismissed in Flask, use **Clear request record** and confirm the prompt. The page takes the same lock and checks that the record still refers to that attempt before clearing it. Then refresh the status. A later installation requires a separate click.
- Clearing the record affects this site only and cannot cancel work in MetaMask. If Flask offers no evidence of the outcome, keep the record. Avoid clearing browser site data while an installation may still be pending.

These safeguards apply to pages sharing this origin and browser storage partition. Separate browser profiles, isolated storage partitions, different origins, and cleared or evicted site data can bypass coordination. The preview has no global view of pending requests in MetaMask.

## Manual validation on November 27, 2026

Manual testing in Brave with MetaMask Flask confirmed the following behavior for the private preview.

- A clean installation from the experimental frontend showed version `0.1.0`, the expected name lookup and network access permissions, and the Helyx Names visual identity. The connection persisted after a reload.
- Refresh detected Snap removal. Rejecting an installation request showed recovery guidance, and recovery succeeded after a fresh status check.
- A pending installation blocked a second tab from submitting another request. The unresolved-request record continued to block installation after reloading. After the request outcome was verified in Flask, explicit recovery cleared the record. **Clear request record** was hidden when there was no unresolved record.
- Connections succeeded from both loopback origins, `http://127.0.0.1:8080` and `http://127.0.0.1:8000`. Whether Flask reused or reinstalled the local Snap during the cross-origin test was not independently established.
- Preliminary keyboard navigation passed.
- MetaMask resolved `helyx.gl1`, `lucas.gl1`, and `helyxlab.gl1` natively on Genesis L1. A nonexistent name remained unresolved.

## Automated validation

The integration worktree passed all 460 frontend tests and JavaScript syntax checks. Tracked and untracked files passed whitespace checks. These checks were run without making wallet requests to a live provider.

## Remaining validation and release limits

Full screen-reader testing, revocation while confirmation is pending, and a native reverse lookup demonstration remain outstanding. Request coordination has no coverage across origins or storage partitions. The page remains a private Flask preview pending official MetaMask approval.
