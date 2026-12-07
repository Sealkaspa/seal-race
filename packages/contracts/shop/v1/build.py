#!/usr/bin/env python3
"""Reproducible build of the Seal Race shop: Locker, then Shop per network.

    build.py                         compile into artifacts/ and write artifacts/manifest.json and artifacts/vectors.json
    build.py --check                 compile into a temporary directory and compare byte for byte (exit 1 on a diff)
    build.py --src S --out D         a build of the sources in directory S into D (mutants)
    build.py --tn10-fund <address>   use this kaspatest: address as the testnet-10 payout (replaces the placeholder of
                                     networks.json for this run; edit networks.json to make it permanent)

The Locker carries no network constant: one build serves every network. The Shop carries the fund's script and the
Locker template, so each network has its own Shop template and lineage. The pipeline, each step depending only on
earlier ones:

  1. compiler pin: vendor/silverscript at v1.0.0 (3ed9733)
  2. Locker compiled with a placeholder state: state span (1, 108); the template hash LOCKER_H is the same for two
     further states
  3. per network (networks.json): the fund address decoded (Kaspa bech32 checksum, version 0 Schnorr P2PK, 32-byte
     key) into FUND_SPK; Shop(FUND_SPK, LOCKER_H, lockerSuffixLen) compiled with a placeholder state: state span
     (1, 132); the template hash the same for two further states; the genesis catalogue checked with the contract's
     own catalogue rule and encoded
  4. vectors.json: addresses, payloads and price cases shared with the builder's tests (packages/txbuilder/test/shop.test.ts)
  5. manifest: every input with SHA-256, every output hash, the constants
"""
import hashlib, json, os, re, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACTS = os.path.abspath(os.path.join(HERE, "../.."))
SILVERC = os.path.join(CONTRACTS, "vendor/silverscript/target/release/silverc")
SILVERC_COMMIT = "3ed973335b59269293564805cc2c58a14595ec03"
LOCKER_STATE_LEN = 108
SHOP_STATE_LEN = 132
NETWORKS = ("tn10", "mainnet")
SHOP_CONSTANTS = ("BUNDLES", "BUNDLE_BYTES", "SOMPI_PER_KAS", "PRICE_MIN_KAS", "LOCKER_KAS", "LOCKER_VERSION", "LOCKER_PREFIX_LEN",
                  "LOCKER_OUT", "FUND_OUT", "MAX_OUTPUTS", "RETIRE_FEE_CAP", "SIGHASH_ALL", "BUNDLE_CODE", "RECEIPT_LEN", "CATALOGUE_RECORD_LEN")
LOCKER_CONSTANTS = ("SIGHASH_ALL", "SIGHASH_ALL_ANYONECANPAY", "CLOSE_FEE_CAP")
TN10_PLACEHOLDER_PK = hashlib.blake2b(b"seal-race shop tn10 payout placeholder", digest_size=32).digest()


def die(msg):
    sys.exit(f"build.py: {msg}")


def sha256(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def blake2b(data):
    return hashlib.blake2b(data, digest_size=32).digest()


def top_files(d):
    return sorted(n for n in os.listdir(d) if os.path.isfile(os.path.join(d, n)))


def silverc_commit():
    git = os.path.join(CONTRACTS, "vendor/silverscript/.git")
    if os.path.isfile(git):  # a linked checkout or submodule: `gitdir: <path>`
        git = os.path.join(os.path.dirname(git), open(git).read().split(":", 1)[1].strip())
    head = os.path.join(git, "HEAD")
    if not os.path.exists(head):
        die("vendor/silverscript is not a git checkout: clone https://github.com/kaspanet/silverscript into packages/contracts/vendor/silverscript, check out " + SILVERC_COMMIT + " and run cargo build --release there")
    ref = open(head).read().strip()
    if ref.startswith("ref: "):
        p = os.path.join(git, ref[5:])
        if os.path.exists(p):
            ref = open(p).read().strip()
        else:
            packed = open(os.path.join(git, "packed-refs")).read()
            ref = re.search(r"^([0-9a-f]{40}) " + re.escape(ref[5:]) + "$", packed, re.M).group(1)
    return ref


# ---- Kaspa addresses (bech32 with the cashaddr checksum, as rusty-kaspa crypto/addresses) -----------------------------

CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"


def polymod(values):
    c = 1
    for d in values:
        c0 = c >> 35
        c = ((c & 0x07FFFFFFFF) << 5) ^ d
        for i, g in enumerate((0x98F2BC8E61, 0x79B76D99E2, 0xF33E5FB3C4, 0xAE2EABE2A8, 0x1E4F43E470)):
            if c0 & (1 << i):
                c ^= g
    return c ^ 1


def conv(data, frm, to, pad):
    acc, bits, out = 0, 0, []
    for v in data:
        acc = (acc << frm) | v
        bits += frm
        while bits >= to:
            bits -= to
            out.append((acc >> bits) & ((1 << to) - 1))
    if pad and bits:
        out.append((acc << (to - bits)) & ((1 << to) - 1))
    elif not pad and (bits >= frm or (acc << (to - bits)) & ((1 << to) - 1)):
        raise ValueError("non-zero padding")
    return out


def decode_address(addr, prefix):
    """(version, payload) of a Kaspa address with this prefix; dies on a bad checksum."""
    if ":" not in addr or addr.split(":", 1)[0] != prefix:
        die(f"{addr}: not a {prefix}: address")
    body = addr.split(":", 1)[1]
    vals = [CHARSET.index(ch) for ch in body]
    if polymod([ord(ch) & 0x1F for ch in prefix] + [0] + vals) != 0:
        die(f"{addr}: bad checksum")
    data = bytes(conv(vals[:-8], 5, 8, False))
    return data[0], data[1:]


def encode_address(version, payload, prefix):
    vals = conv(bytes([version]) + payload, 8, 5, True)
    pm = polymod([ord(ch) & 0x1F for ch in prefix] + [0] + vals + [0] * 8)
    return prefix + ":" + "".join(CHARSET[v] for v in vals + [(pm >> (5 * (7 - i))) & 31 for i in range(8)])


def p2pk_spk36(pk):
    return bytes([0, 0, 0x20]) + pk + bytes([0xAC])


# ---- compile ------------------------------------------------------------------------------------------------------------

def b(x):
    return {"kind": "bytes", "value": list(x)}


def i(x):
    return {"kind": "int", "value": x}


def compile_to(src, contract, ctor_values, out_path):
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    ctor_path = out_path.replace(".artifact.json", ".ctor.json")
    with open(ctor_path, "w") as f:
        json.dump(ctor_values, f, indent=1)
        f.write("\n")
    r = subprocess.run([SILVERC, src, "--ctor", ctor_path, "-o", out_path], capture_output=True, text=True)
    if r.returncode != 0:
        die(f"silverc failed on {src} with {ctor_path}: {r.stdout}{r.stderr}")
    c = json.load(open(out_path))["contracts"][contract]["compiled"]
    return bytes(c["bytecode"]), c


def int_const(source, name, file):
    m = re.search(r"int constant %s = ([0-9_]+);" % name, source)
    if not m:
        die(f"{file}: constant {name} not found")
    return int(m.group(1).replace("_", ""))


def check_template(src, contract, ctor_head, probes, state_len, bc, h, label):
    with tempfile.TemporaryDirectory() as t:
        for n, probe in enumerate(probes):
            pbc, pc = compile_to(src, contract, ctor_head + probe, os.path.join(t, f"probe{n}.artifact.json"))
            if bytes(pc["template_hash"]) != h or pbc[:1] != bc[:1] or pbc[1 + state_len:] != bc[1 + state_len:]:
                die(f"the {label} template changes with its state (probe {n})")


# ---- the catalogue (the contract's rules, shop.sil requireCatalogue / quote) ---------------------------------------------

def encode_catalogue(cat):
    prices = bytearray(64)
    for slot, kas in cat["prices"].items():
        s = int(slot)
        prices[2 * s:2 * s + 2] = int(kas).to_bytes(2, "big")
    bundles = bytearray(24)
    if len(cat["bundles"]) > 4:
        die("at most 4 bundles")
    for k, bun in enumerate(cat["bundles"]):
        parts = list(bun["parts"]) + [0] * (4 - len(bun["parts"]))
        bundles[6 * k:6 * k + 4] = bytes(parts)
        bundles[6 * k + 4:6 * k + 6] = int(bun["price"]).to_bytes(2, "big")
    return bytes(prices), bytes(bundles)


def price_at(prices, s):
    return int.from_bytes(prices[2 * s:2 * s + 2], "big")


def catalogue_problem(prices, bundles, price_min):
    if len(prices) != 64 or len(bundles) != 24:
        return "prices are 64 bytes and bundles 24"
    if price_at(prices, 0) != 0:
        return "slot 0 is never on sale"
    for k in range(4):
        p = list(bundles[6 * k:6 * k + 4])
        bp = int.from_bytes(bundles[6 * k + 4:6 * k + 6], "big")
        if p[0] == 0:
            if any(p[1:]) or bp != 0:
                return f"bundle {k}: an empty bundle has no parts and price 0"
            continue
        if bp < price_min:
            return f"bundle {k}: price below {price_min} KAS"
        seen = [x for x in p if x != 0]
        if p[:len(seen)] != seen:
            return f"bundle {k}: parts first, then zeros"
        if any(seen[j] >= seen[j + 1] for j in range(len(seen) - 1)):
            return f"bundle {k}: parts in strictly ascending order"
        for x in seen:
            if x >= 32 or price_at(prices, x) == 0:
                return f"bundle {k}: part {x} is not on sale"
        if 2 * bp < sum(price_at(prices, x) for x in seen):
            return f"bundle {k}: price below half its parts"
    return None


def quote(prices, bundles, kind, index, owned):
    """(price KAS, receipt code, newOwned) of a purchase, or None when the contract refuses it."""
    owned = bytearray(owned)
    if kind == 0:
        if index < 1 or index >= 32 or price_at(prices, index) == 0 or owned[index] != 0:
            return None
        new = bytearray(owned)
        new[index] = 1
        return price_at(prices, index), index, bytes(new)
    if index < 0 or index >= 4:
        return None
    parts = [x for x in bundles[6 * index:6 * index + 4] if x != 0]
    bp = int.from_bytes(bundles[6 * index + 4:6 * index + 6], "big")
    total = sum(price_at(prices, x) for x in parts)
    have = sum(price_at(prices, x) for x in parts if owned[x] == 1)
    missing = total - have
    if missing <= 0:
        return None
    new = bytearray(owned)
    for x in parts:
        new[x] = 1
    return max(bp - have, (missing + 1) // 2), 0x8000 + index, bytes(new)


def receipt(code, price, new_owned):
    return b"KG\x01\x09" + code.to_bytes(2, "big") + price.to_bytes(2, "big") + bytes(new_owned)


def catalogue_record(version):
    return b"KG\x01\x0c" + version.to_bytes(2, "big")


# ---- KCC-1 state encodings (the redeem scripts of a state; shared with the builder) ---------------------------------------

def push_int8(v):
    return bytes([0x08]) + v.to_bytes(8, "little", signed=True)


def locker_state(shop_id, owner_pk, owned, version):
    return bytes([0x20]) + shop_id + bytes([0x20]) + owner_pk + bytes([0x20]) + owned + push_int8(version)


def shop_state(version, admin_pk, prices, bundles):
    return push_int8(version) + bytes([0x20]) + admin_pk + bytes([0x40]) + prices + bytes([0x18]) + bundles


def p2sh_spk(program):
    return bytes([0, 0, 0xAA, 0x20]) + blake2b(program) + bytes([0x87])


# ---- the build ------------------------------------------------------------------------------------------------------------

LOCKER_PLACEHOLDER = [b(bytes([0x11]) * 32), b(bytes([0x22]) * 32), b(bytes(32)), i(1)]
LOCKER_PROBES = ([b(bytes(32)), b(bytes(32)), b(bytes(32)), i(0)], [b(bytes([0xFF]) * 32), b(bytes([0xFF]) * 32), b(bytes([1]) * 32), i(2**62)])
SHOP_PLACEHOLDER = [i(1), b(bytes([0x44]) * 32), b(bytes(64)), b(bytes(24))]
SHOP_PROBES = ([i(0), b(bytes(32)), b(bytes(64)), b(bytes(24))], [i(2**62), b(bytes([0xFF]) * 32), b(bytes([0xFF]) * 64), b(bytes([0xFF]) * 24)])


def build(root, src_dir=HERE, tn10_fund=None):
    out_dir = os.path.join(root, "artifacts")
    os.makedirs(out_dir, exist_ok=True)
    for n in os.listdir(out_dir):
        if os.path.isfile(os.path.join(out_dir, n)):
            os.remove(os.path.join(out_dir, n))
    log = []

    def say(msg):
        log.append(msg)
        print(msg)

    commit = silverc_commit()
    if commit != SILVERC_COMMIT:
        die(f"silverc checkout is {commit}, expected v1.0.0 = {SILVERC_COMMIT}")
    if not os.access(SILVERC, os.X_OK):
        die(f"{SILVERC} is not built")
    say(f"1. silverc v1.0.0 ({commit})")

    locker_src = os.path.join(src_dir, "locker.sil")
    shop_src = os.path.join(src_dir, "shop.sil")
    nets_path = os.path.join(src_dir, "networks.json")
    nets = json.load(open(nets_path))
    locker_text, shop_text = open(locker_src).read(), open(shop_src).read()
    lconsts = {n: int_const(locker_text, n, "locker.sil") for n in LOCKER_CONSTANTS}
    sconsts = {n: int_const(shop_text, n, "shop.sil") for n in SHOP_CONSTANTS}
    if lconsts["SIGHASH_ALL"] != sconsts["SIGHASH_ALL"]:
        die("SIGHASH_ALL differs between locker.sil and shop.sil")

    lbc, lc = compile_to(locker_src, "Locker", LOCKER_PLACEHOLDER, os.path.join(out_dir, "locker.artifact.json"))
    span = lc["state_span"]
    if (span["offset"], span["len"]) != (1, LOCKER_STATE_LEN):
        die(f"Locker state span {span}, expected (1, {LOCKER_STATE_LEN})")
    locker_h = bytes(lc["template_hash"])
    check_template(locker_src, "Locker", [], LOCKER_PROBES, LOCKER_STATE_LEN, lbc, locker_h, "Locker")
    lsuffix = lbc[1 + LOCKER_STATE_LEN:]
    if lbc[:1] != bytes([0x6B]) or sconsts["LOCKER_PREFIX_LEN"] != 1:
        die("the Locker prefix is not the one byte 6b the Shop reads")
    say(f"2. Locker {len(lbc)} B, state span (1, {LOCKER_STATE_LEN}), suffix {len(lsuffix)} B, template hash {locker_h.hex()} (same for two probe states); "
        + "; ".join(f"{k} {v}" for k, v in lconsts.items()))

    shops = {}
    for net in NETWORKS:
        cfg = nets["networks"][net]
        placeholder = False
        addr = tn10_fund if (net == "tn10" and tn10_fund) else cfg["fundAddress"]
        if addr is None:
            if net != "tn10":
                die(f"{net}: no fund address")
            fund_pk, placeholder = TN10_PLACEHOLDER_PK, True
            addr = encode_address(0, fund_pk, cfg["prefix"])
        else:
            version, fund_pk = decode_address(addr, cfg["prefix"])
            if version != 0 or len(fund_pk) != 32:
                die(f"{addr}: not a version 0 Schnorr P2PK address with a 32-byte key")
        if encode_address(0, fund_pk, cfg["prefix"]) != addr:
            die(f"{addr}: does not re-encode")
        fund_spk = p2pk_spk36(fund_pk)
        head = [b(fund_spk), b(locker_h), i(len(lsuffix))]
        sbc, sc = compile_to(shop_src, "Shop", head + SHOP_PLACEHOLDER, os.path.join(out_dir, f"shop.{net}.artifact.json"))
        span = sc["state_span"]
        if (span["offset"], span["len"]) != (1, SHOP_STATE_LEN):
            die(f"Shop ({net}) state span {span}, expected (1, {SHOP_STATE_LEN})")
        shop_h = bytes(sc["template_hash"])
        check_template(shop_src, "Shop", head, SHOP_PROBES, SHOP_STATE_LEN, sbc, shop_h, f"Shop ({net})")
        if fund_spk not in sbc[1 + SHOP_STATE_LEN:]:
            die(f"Shop ({net}): the fund script is not in the template")
        prices, bundles = encode_catalogue(cfg["catalogue"])
        p = catalogue_problem(prices, bundles, sconsts["PRICE_MIN_KAS"])
        if p:
            die(f"{net} genesis catalogue: {p}")
        suffix = sbc[1 + SHOP_STATE_LEN:]
        shops[net] = {"fundAddress": addr, "fundIsPlaceholder": placeholder, "fundSpk": fund_spk.hex(), "templateHash": shop_h.hex(), "bytecodeBytes": len(sbc),
                      "stateSpan": {"offset": 1, "length": SHOP_STATE_LEN}, "prefix": sbc[:1].hex(),
                      "suffix": {"bytes": len(suffix), "hex": suffix.hex(), "sha256": hashlib.sha256(suffix).hexdigest()},
                      "genesisCatalogue": {"prices": prices.hex(), "bundles": bundles.hex()}}
        say(f"3. Shop ({net}) {len(sbc)} B, state span (1, {SHOP_STATE_LEN}), suffix {len(suffix)} B, template hash {shop_h.hex()} (same for two probe states); "
            + f"fund {addr}{' (PLACEHOLDER)' if placeholder else ''}; genesis catalogue well formed")
    say("   " + "; ".join(f"{k} {v}" for k, v in sconsts.items()))

    # 4. vectors
    vec = vectors(lbc, lsuffix, shops, nets, sconsts)
    with open(os.path.join(out_dir, "vectors.json"), "w") as f:
        json.dump(vec, f, indent=1)
        f.write("\n")
    say(f"4. vectors: {len(vec['quotes'])} price cases, {len(vec['addresses'])} addresses, {len(vec['catalogueProblems'])} catalogue refusals")

    lart = json.load(open(os.path.join(out_dir, "locker.artifact.json")))["contracts"]["Locker"]
    sart = json.load(open(os.path.join(out_dir, "shop.tn10.artifact.json")))["contracts"]["Shop"]
    manifest = {
        "set": "seal-race-shop", "version": "1",
        "compiler": {"name": "silverc", "tag": "v1.0.0", "commit": commit},
        "inputs": {"sources": {"shop": {"file": "shop/v1/shop.sil", "sha256": sha256(shop_src)}, "locker": {"file": "shop/v1/locker.sil", "sha256": sha256(locker_src)},
                               "networks": {"file": "shop/v1/networks.json", "sha256": sha256(nets_path)}}},
        "constants": {"shop": sconsts, "locker": lconsts},
        "locker": {"templateHash": locker_h.hex(), "bytecodeBytes": len(lbc), "stateSpan": {"offset": 1, "length": LOCKER_STATE_LEN}, "prefix": lbc[:1].hex(),
                   "suffix": {"bytes": len(lsuffix), "hex": lsuffix.hex(), "sha256": hashlib.sha256(lsuffix).hexdigest()},
                   "entries": {name: e["dispatch_tag"] for name, e in sorted(lart["entries"].items())}},
        "shop": {"entries": {name: e["dispatch_tag"] for name, e in sorted(sart["entries"].items())}, "networks": shops},
    }
    files = {}
    with open(os.path.join(out_dir, "build-report.txt"), "w") as f:
        f.write("\n".join(log) + "\n")
    for n in top_files(out_dir):
        p = os.path.join(out_dir, n)
        files[os.path.relpath(p, root)] = sha256(p)
    manifest["sha256"] = dict(sorted(files.items()))
    with open(os.path.join(out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
        f.write("\n")
    return manifest


def vectors(lbc, lsuffix, shops, nets, sconsts):
    """Deterministic cases shared with the builder's tests: every value derives from fixed bytes, never a key."""
    prices, bundles = bytes.fromhex(shops["tn10"]["genesisCatalogue"]["prices"]), bytes.fromhex(shops["tn10"]["genesisCatalogue"]["bundles"])
    z = bytes(32)

    def owned_of(*slots):
        o = bytearray(32)
        for s in slots:
            o[s] = 1
        return bytes(o)

    cases = [("galaxy from nothing", 0, 2, z), ("test-gold", 0, 1, z), ("fedora alone", 0, 7, z), ("goggles with fedora owned", 0, 10, owned_of(7)),
             ("sutton from nothing", 1, 0, z), ("sutton owning the fedora", 1, 0, owned_of(7)), ("sutton owning the glasses", 1, 0, owned_of(8)),
             ("sutton owning both (refused)", 1, 0, owned_of(7, 8)), ("galaxy already owned (refused)", 0, 2, owned_of(2)),
             ("jacket, not on sale (refused)", 0, 9, z), ("slot 0 (refused)", 0, 0, z), ("empty bundle 1 (refused)", 1, 1, z)]
    quotes = []
    for name, kind, index, owned in cases:
        q = quote(prices, bundles, kind, index, owned)
        quotes.append({"name": name, "kind": kind, "index": index, "owned": owned.hex(),
                       **({"refused": True} if q is None else {"price": q[0], "code": q[1], "newOwned": q[2].hex(), "receipt": receipt(q[1], q[0], q[2]).hex()})})
    # A catalogue with a three-part bundle, where the floor (half the missing parts) matters.
    p3 = bytearray(prices)
    b3 = bytearray(bundles)
    b3[6:12] = bytes([2, 3, 4, 0]) + (160).to_bytes(2, "big")
    for name, owned in (("three-part 160 from nothing", z), ("three-part owning one part", owned_of(2)), ("three-part owning two parts (floor)", owned_of(2, 3))):
        q = quote(bytes(p3), bytes(b3), 1, 1, owned)
        quotes.append({"name": name, "kind": 1, "index": 1, "owned": owned.hex(), "prices": bytes(p3).hex(), "bundles": bytes(b3).hex(),
                       "price": q[0], "code": q[1], "newOwned": q[2].hex(), "receipt": receipt(q[1], q[0], q[2]).hex()})

    bad = []
    def add_bad(name, pr, bu):
        p = catalogue_problem(bytes(pr), bytes(bu), sconsts["PRICE_MIN_KAS"])
        assert p is not None, name
        bad.append({"name": name, "prices": bytes(pr).hex(), "bundles": bytes(bu).hex(), "problem": p})
    pr = bytearray(prices); pr[0:2] = (5).to_bytes(2, "big"); add_bad("slot 0 on sale", pr, bundles)
    bu = bytearray(bundles); bu[0:4] = bytes([8, 7, 0, 0]); add_bad("parts not ascending", prices, bu)
    bu = bytearray(bundles); bu[0:4] = bytes([7, 7, 0, 0]); add_bad("a part twice", prices, bu)
    bu = bytearray(bundles); bu[0:4] = bytes([7, 9, 0, 0]); add_bad("a part not on sale", prices, bu)
    bu = bytearray(bundles); bu[4:6] = bytes(2); add_bad("bundle price 0", prices, bu)
    bu = bytearray(bundles); bu[6:12] = bytes([0, 0, 0, 0, 0, 5]); add_bad("empty bundle with a price", prices, bu)
    bu = bytearray(bundles); bu[0:4] = bytes([7, 0, 8, 0]); add_bad("a gap between parts", prices, bu)
    bu = bytearray(bundles); bu[4:6] = (99).to_bytes(2, "big"); add_bad("bundle below half its parts", prices, bu)

    # Addresses of fixed states (the P2SH script of each program; the builder must give the same bytes).
    shop_id = blake2b(b"vector shop id")
    owner = blake2b(b"vector owner key")
    admin = blake2b(b"vector admin key")
    addresses = []
    for name, owned in (("locker, galaxy", owned_of(2)), ("locker, sutton", owned_of(7, 8))):
        prog = bytes([0x6B]) + locker_state(shop_id, owner, owned, 1) + lsuffix
        addresses.append({"name": name, "program": "locker", "state": {"shopId": shop_id.hex(), "ownerPk": owner.hex(), "owned": owned.hex(), "version": 1},
                          "spk": p2sh_spk(prog).hex()})
    for net, s in shops.items():
        st = shop_state(1, admin, bytes.fromhex(s["genesisCatalogue"]["prices"]), bytes.fromhex(s["genesisCatalogue"]["bundles"]))
        prog = bytes([0x6B]) + st + bytes.fromhex(s["suffix"]["hex"])
        addresses.append({"name": f"shop {net} genesis catalogue", "program": f"shop.{net}", "state": {"version": 1, "adminPk": admin.hex(),
                          "prices": s["genesisCatalogue"]["prices"], "bundles": s["genesisCatalogue"]["bundles"]}, "spk": p2sh_spk(prog).hex()})
    return {"comment": "build.py output; values from fixed bytes, no keys. Shared with packages/txbuilder/test/shop.test.ts.",
            "catalogue": {"prices": prices.hex(), "bundles": bundles.hex()}, "quotes": quotes, "catalogueProblems": bad, "addresses": addresses,
            "catalogueRecords": [{"version": v, "payload": catalogue_record(v).hex()} for v in (2, 255, 256, 65535)]}


def main():
    args = sys.argv[1:]
    src_dir = os.path.abspath(args[args.index("--src") + 1]) if "--src" in args else HERE
    tn10_fund = args[args.index("--tn10-fund") + 1] if "--tn10-fund" in args else None
    if "--out" in args:
        root = os.path.abspath(args[args.index("--out") + 1])
        build(root, src_dir, tn10_fund)
        print(f"wrote {root}/artifacts (build of {src_dir})")
        return
    if "--check" not in args:
        build(HERE, HERE, tn10_fund)
        print("wrote shop/v1/artifacts/manifest.json")
        return
    with tempfile.TemporaryDirectory() as t:
        build(t, HERE, tn10_fund)
        diffs = []
        a, c = os.path.join(t, "artifacts"), os.path.join(HERE, "artifacts")
        for n in top_files(a):
            committed = os.path.join(c, n)
            if not os.path.isfile(committed) or open(committed, "rb").read() != open(os.path.join(a, n), "rb").read():
                diffs.append(n)
        for n in top_files(c):
            if not os.path.isfile(os.path.join(a, n)):
                diffs.append(f"{n} (not produced by the build)")
        if diffs:
            print("NOT reproducible:\n  " + "\n  ".join(sorted(diffs)))
            sys.exit(1)
        print("reproducible: shop/v1/artifacts rebuild byte for byte")


if __name__ == "__main__":
    main()
