# Contracts

Seal Race uses two covenant designs on Kaspa, written in [Silverscript](https://github.com/kaspanet/silverscript)
v1.0.0 (pinned at commit `3ed9733`):

- **`RaceDeposit`** (`packages/contracts/race/v1/race_deposit.sil`): one player's session deposit. Every move, chat line
  and emote of a race is a transaction that spends the deposit back to itself.
- **`Shop` and `Locker`** (`packages/contracts/shop/v1/shop.sil`, `locker.sil`): a singleton shop cell that carries the
  catalogue, and one record per player of the items they own. Every purchase pays a fixed fund address.

Both follow the same rules: no keeper, no server key, nothing a game server could steal, and every guarantee enforced
by the covenant itself rather than by the server.

## Builds

Each contract folder has a reproducible build:

```sh
# once: the compiler at the pinned commit
git clone https://github.com/kaspanet/silverscript packages/contracts/vendor/silverscript
git -C packages/contracts/vendor/silverscript checkout 3ed973335b59269293564805cc2c58a14595ec03
(cd packages/contracts/vendor/silverscript && cargo build --release)

python3 packages/contracts/race/v1/build.py            # compile into artifacts/ and write the manifest
python3 packages/contracts/race/v1/build.py --check    # rebuild into a temp dir and compare byte for byte
python3 packages/contracts/shop/v1/build.py --check
```

`artifacts/` holds the compiled artifacts, the constructor arguments, a build report and `manifest.json` (every input
and output with its SHA-256, the template hashes, the program suffixes and the constants). The TypeScript libraries
read the program suffixes from these files and the tests check every value against the manifest.

The test vectors (`packages/contracts/shop/v1/artifacts/vectors.json` and `packages/seal-race-net/src/chain/vectors.ts`)
and the compute budgets were produced with the covenant VM during development. That VM harness is not included in this
repository, so the tests here check the TypeScript builders against the vectors and the manifests; they do not run the
contracts' scripts. Rebuilding the artifacts with `build.py --check` confirms the bytecode matches the sources.

A covenant program is `prefix || state || suffix`: the state sits at a fixed span, so the template hash is the same for
every state (the build checks this with two probe states). A cell's address is the P2SH of its whole program.

## RaceDeposit

### State (92 bytes)

| Field | What |
| --- | --- |
| `sessionKey` | x-only Schnorr key created in the player's tab for this deposit (fresh per deposit) |
| `ownerPk` | x-only Schnorr key of the refund address: the player's wallet, or the sponsor wallet for a sponsored race |
| `depositId` | 16 random bytes: one script per deposit, whatever the keys |
| `expiryDaa` | DAA score from which anyone may refund (deposit + 864,000, about 24 h at 10 blocks per second) |

### Entries

| Entry | Who | Rules (all enforced by the contract) |
| --- | --- | --- |
| `record(sig)` | session key | exactly one input and one output; SIGHASH_ALL only; the output is the same deposit script, not covenant-bound, holds at least `MIN_KEEP` and at least the input less `RECORD_FEE_CAP`. The payload (moves `KG 01 08`, chat `KG 01 0B`, emotes `KG 01 0D`) is signed but never read |
| `withdraw(sig)` | session key, any time | exactly one input and one output; SIGHASH_ALL only; the output pays the owner's P2PK, at least the input less `WITHDRAW_FEE_CAP` |
| `reclaim(ownerIdx)` | the owner's wallet, any time | input `ownerIdx` (not this one) is the owner's P2PK, so the owner's wallet signs its own ordinary input; the output at this input's own index pays the owner's P2PK at least the whole deposit; the fee comes from the owner's input |
| `refundExpired()` | anyone, no key | once the DAA score reaches `expiryDaa`; exactly one input and one output, the owner's P2PK, at least the input less `REFUND_FEE_CAP` |

### Constants

| Constant | Value | Why |
| --- | --- | --- |
| `MIN_KEEP` | 0.12 KAS | a record may not leave less, so a stolen session key can burn at most the deposit less 0.12 KAS, and the last refund is still far above the 0.02 KAS P2PK output floor |
| `RECORD_FEE_CAP` | 0.005 KAS | a record measures about 0.0024 KAS at the floor feerate: about twice that for a busy network |
| `WITHDRAW_FEE_CAP` | 0.005 KAS | a withdraw measures about 0.0023 KAS |
| `REFUND_FEE_CAP` | 0.005 KAS | a keyless refund measures about 0.0015 KAS |

The game makes deposits from 0.5 KAS up with no maximum (the contract accepts any value) and expires them after about
24 hours (2 hours for a sponsored first race).

### Guarantees

Whoever holds the session key (a stolen key, a malicious script in the tab, the game server):

- nothing is ever paid to any script but this deposit's own (`record`) and the owner's P2PK (the other three entries);
- every record keeps at least `MIN_KEEP` in the deposit, so the owner always gets back at least `MIN_KEEP` less one
  refund fee cap;
- one deposit per transaction (exactly one input, or its own output index in `reclaim`), so two deposits can never be
  satisfied by one payment;
- signatures are SIGHASH_ALL only: a signature covers this outpoint, every output and the payload (KIP-24), so it
  cannot be replayed on another deposit, transaction or record.

For a sponsored deposit the owner is the sponsor's key: the player's session key can only record or return the rest to
the sponsor, and nothing in it can ever reach the player.

### What it cannot guarantee

- **The deposit payment itself** is an ordinary wallet payment the contract never sees: a coin made below the floor
  can only be refunded. The builder refuses deposits below 0.5 KAS and the server checks the amount.
- **What a record says.** The payload is signed but not read; the race result stays the server's simulation.
- **A stolen session key** can burn fees, at most 0.005 KAS per transaction, or send the rest to the owner. It can
  never steal.
- **Records after expiry.** Time checks are lower bounds only: after `expiryDaa` both `record` and `refundExpired` are
  valid; the tab stops using a coin an hour before expiry.
- **Owner key type.** The owner must be a Schnorr P2PK address; the builder refuses ECDSA and P2SH owners.

### Coins and fees

A record spends its coin, and a child cannot be accepted in the same block as its parent, so one coin records about
once a second. The deposit's funding transaction therefore creates up to three `RaceDeposit` outputs at the same
address, and the tab sends each move from the next free coin. No contract change is needed: `record` takes exactly one
input and one output, so coins at one script never interfere. The split follows the KIP-9 storage mass of the funding
transaction (an output of value `v` adds `10¹² / v` grams): two coins from 0.5 KAS, three from about 1 KAS.

At the floor feerate (100 sompi per gram) a one-move record costs about 0.0024 KAS, so a 90 s race with every move on
chain costs about 0.17 KAS in fees. The race gate (`packages/seal-race-net/src/chain/budget.ts`) requires the coins'
value above their floors to cover one such race; the deposit card shows "Top up to race" below it.

## Shop and Locker

### Shop: a singleton lineage `S`

**Template constants**, fixed at build time; each network has its own build (`networks.json`):

| Constant | What |
| --- | --- |
| `fundSpk` | the fund address's P2PK script. Every KAS of every purchase goes here |
| `lockerH`, `lockerSuffixLen` | the `Locker` template |

Because the fund script is in the template, the fund address is part of the Shop's script, its address and its
lineage id. Changing it is a different contract, not an operation.

The mainnet build pays the **Kaspa Dollar fund**, `kaspa:qpy0rvs9mkfa66vnhre4dwsc4c0nu8jhvk0jlfzvq7x8pejjezpujpyrwecl6`.
The testnet-10 build in this repository pays a fixed placeholder key that nobody holds; build your own testnet Shop
with `build.py --tn10-fund <kaspatest: address>`.

**State (132 bytes):** `version` (catalogue version), `adminPk` (the only key that may change the menu), `prices`
(32 slots × u16 KAS; 0 = not on sale) and `bundles` (4 × { 4 slots, u16 KAS }).

| Slot | Item | | Slot | Item |
| --- | --- | --- | --- | --- |
| 1 | Gold Seal (earned, never sold) | | 6 | Gold Chain |
| 2 | Galaxy | | 7 | Navy Fedora |
| 3 | Kaspa Beanie | | 8 | Round Glasses |
| 4 | Ice Crown | | 9 | Puffer Jacket (reserved) |
| 5 | Racing Scarf (a free starter item) | | 10 | Kaspa Ski Goggles |

Bundle 0 is The Sutton Package, `{7, 8}`. Slot codes are fixed forever and never reused.

**Entries:**

1. **`buy(kind, index, newOwned)`**, keyless (the buyer's transaction runs it). Exactly one Shop input and exactly one
   Locker input of this Shop. `kind` 0 buys item `index` (on sale, not owned); `kind` 1 buys bundle `index` (at least
   one part not owned). `newOwned` is `owned` with exactly the bought slots set. Fixed outputs: out0 the Shop with the
   same state and value; out1 the Locker with `owned = newOwned`; out2 the fund, at least the price; out3 optional
   change. No other output may be covenant-bound. The payload must be the receipt `KG 01 09 | code | priceKas | newOwned`.
2. **`open(kind, index, ownerPk)`**, keyless: the first purchase, which creates the buyer's Locker. Some input pays
   `P2PK(ownerPk)`, so a buyer can only open their own Locker. out1 is the genesis of a new Locker lineage `K`,
   recomputed here with the KIP-20 rule from this input's outpoint, so the group has exactly one member.
3. **`setCatalogue(newState, sig)`**, `adminPk`, SIGHASH_ALL only: a new catalogue with `version + 1`, every price on
   sale at least 1 KAS, every bundle well formed; payload `KG 01 0C | version`. The admin key cannot change the fund,
   move KAS out of the Shop, touch a Locker or make an item free.
4. **`retire(sig)`**, `adminPk`: ends the lineage; the Shop's KAS go to the fund. Lockers stay as read-only records.

There is no withdraw and no refund path: nothing in the Shop can pay anyone but miners and the fund.

### Locker: one lineage `K` per player

**State (108 bytes):** `shopId`, `ownerPk`, `owned` (32 bytes, 0 or 1 per slot), `version`. A new Locker holds 2 KAS of
the buyer's own, returned by `close`.

1. **`buy(witness)`**, the owner: signed SIGHASH_ALL or SIGHASH_ALL|ANYONECANPAY (0x81). Exactly one input of
   `shopId`, so the Shop's `buy` runs and checks every number; exactly one output authorised by this input, the Locker
   with the same template. The lineage id `S` is in the Locker's state, so a cell with the Shop template but another
   lineage (a forged genesis with free prices) does not count.
2. **`close(witness)`**, the owner, SIGHASH_ALL: no Shop input; the lineage ends and the owner gets the Locker's KAS
   back (less at most 0.01 KAS of fee), giving up the items on chain.
3. No transfer: items stay with the key that bought them.

### Price rule

```
item s:     price = prices[s]
bundle b:   partsAll   = sum of prices[p] over b's parts
            partsOwned = sum of prices[p] over the parts already owned
            missing    = partsAll - partsOwned           (> 0, else refused: nothing to buy)
            price      = max(bundle.priceKas - partsOwned, ceil(missing / 2))
fund output >= price * 100,000,000 sompi
```

A part you own comes off a bundle at its full price, and the total for a set is the same in either order. Every loop
is over constant bounds (4 parts, 32 slots).

### The purchase transaction

```
open (first purchase)                         buy (later purchases)
in0  Shop  S       open(kind, idx, ownerPk)   in0  Shop  S       buy(kind, idx, newOwned)
in1+ buyer P2PK    (one pays P2PK(ownerPk))   in1  Locker K      buy (sig 0x81)
                                              in2+ buyer P2PK    (sig 0x81)
out0 Shop'  S      same state, same value     out0 Shop'  S      same state, same value
out1 Locker K      genesis, 2 KAS             out1 Locker' K     owned = newOwned
out2 fund          >= price                   out2 fund          >= price
out3 change        buyer                      out3 change        buyer
payload  KG 01 09 | code | priceKas | newOwned (40 bytes)
```

**Many buyers at once.** Every purchase spends the one Shop cell, so two buyers in the same second conflict. A purchase
never changes the Shop's state, so out0 is identical whichever Shop cell is spent, and the buyer's signatures
(SIGHASH_ALL|ANYONECANPAY) cover their own inputs, every output and the payload but not the Shop input. When another
purchase spends the Shop cell first, the client swaps input 0 for the new cell and resubmits: the wallet is not opened
again, and the buyer pays exactly what they approved. A fake Shop cannot be swapped in (the Locker requires lineage
`S`), and a catalogue change alters out0, so a purchase can never be re-pointed across a price change. An `open`
derives `K` from the Shop input, so a lost race on a first purchase needs one more approval.

### Guarantees

- Every Locker change is backed by a payment of at least the on-chain price, to the fund, for exactly that change.
- Lockers are genuine by construction: a Locker of lineage `K` with `shopId = S` has a genesis authorised by an `S`
  input running `open`, which anyone can check from the chain.
- The Shop's KAS can only stay in the Shop or go to the fund; a Locker's KAS can only stay in the Locker or go back to
  its owner.
- One Shop and one Locker per transaction at fixed indexes, so one payment can never be counted twice.

### Not enforced on chain

- What an item looks like in the game: the game reads the Locker and draws the item.
- The Shop's own genesis: a KIP-20 genesis is not validated by its own covenant. The server checks the published
  genesis once before it trusts lineage `S` (exactly one output bound to `S`, its covenant id recomputed, its script the
  Shop of this network with the stated catalogue), and so can anyone.
- That the admin key sets sensible prices: only the floor and well-formedness are enforced.

### Deployment modes

| Network | Purchases |
| --- | --- |
| mainnet | plain payments to the Kaspa Dollar fund (`SEAL_RACE_SHOP_CONTRACT=0`), checked by the server at depth before the item is granted; the Shop covenant's mainnet build pays the same address |
| testnet-10 | the Shop and Locker covenants (`SEAL_RACE_SHOP_CONTRACT=1`): the server grants items by reading Lockers from the chain |

## Payload registry

Every Seal Race payload starts with `KG 01 <kind>`; integers are big-endian. The registry and its strict codecs are in
`packages/seal-race-net/src/chain/payload.ts`.

| Kind | Name | Layout after `4B 47 01 <kind>` |
| --- | --- | --- |
| 08 | moves | raceId(16) seat(1) k(u16) n(u8) n × (tick u16, action u8) |
| 09 | shop receipt | code(u16) priceKas(u16) newOwned(32) |
| 0A | tip | raceId(16) toSeat(1) |
| 0B | chat | roomTag(8) seq(u16) kind(u8) body; a typed line is a 32-byte BLAKE2b fingerprint, never the text |
| 0C | catalogue | version(u16) |
| 0D | emotes | roomTag(8) n × (seq u16, emote u8) |

Kinds 01 to 05 are reserved for race anchors.

## Reviewing the contracts

The Silverscript sources are short and commented line by line; start with the header of each `.sil` file, which lists
the spend paths and what each one guarantees. The builders and checks that use them are in
`packages/seal-race-net/src/chain` (deposits) and `packages/txbuilder/src` (Shop). Please report anything that breaks
a guarantee above privately, as described in [SECURITY.md](../SECURITY.md).
