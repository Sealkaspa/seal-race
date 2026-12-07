#!/usr/bin/env python3
"""Reproducible build of the Seal Race deposit: RaceDeposit.

    build.py                  compile into artifacts/ and write artifacts/manifest.json
    build.py --check          compile into a temporary directory and compare byte for byte (exit 1 on a diff)
    build.py --src S --out D  a build of the sources in directory S into D (mutants)

The deposit carries no lineage id and no network constant: one build serves every deposit on every network (the
keys, the deposit id and the expiry are its state). The pipeline, each step depending only on earlier ones:

  1. compiler pin: vendor/silverscript at v1.0.0 (3ed9733)
  2. RaceDeposit compiled with a placeholder state: the state span must be (1, 92); the template hash must be the same
     for two further states (it never depends on a deposit's keys, id or expiry)
  3. manifest: every input with SHA-256, every output hash, the constants
"""
import hashlib, json, os, re, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACTS = os.path.abspath(os.path.join(HERE, "../.."))
SILVERC = os.path.join(CONTRACTS, "vendor/silverscript/target/release/silverc")
SILVERC_COMMIT = "3ed973335b59269293564805cc2c58a14595ec03"
STATE_LEN = 92
CONSTANTS = ("MIN_KEEP", "RECORD_FEE_CAP", "WITHDRAW_FEE_CAP", "REFUND_FEE_CAP", "SIGHASH_ALL")


def die(msg):
    sys.exit(f"build.py: {msg}")


def sha256(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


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


def compile_to(src, ctor_values, out_path):
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    ctor_path = out_path.replace(".artifact.json", ".ctor.json")
    with open(ctor_path, "w") as f:
        json.dump(ctor_values, f, indent=1)
        f.write("\n")
    r = subprocess.run([SILVERC, src, "--ctor", ctor_path, "-o", out_path], capture_output=True, text=True)
    if r.returncode != 0:
        die(f"silverc failed on {src} with {ctor_path}: {r.stdout}{r.stderr}")
    c = json.load(open(out_path))["contracts"]["RaceDeposit"]["compiled"]
    return bytes(c["bytecode"]), c


def b(x):
    return {"kind": "bytes", "value": list(x)}


def i(x):
    return {"kind": "int", "value": x}


def int_const(source, name):
    m = re.search(r"int constant %s = ([0-9_]+);" % name, source)
    if not m:
        die(f"race_deposit.sil: constant {name} not found")
    return int(m.group(1).replace("_", ""))


def state(session, owner, deposit_id, expiry):
    return [b(session), b(owner), b(deposit_id), i(expiry)]


PLACEHOLDER = state(bytes([0x11]) * 32, bytes([0x22]) * 32, bytes([0x33]) * 16, 100_000_000)
PROBES = (state(bytes(32), bytes(32), bytes(16), 0), state(bytes([0xFF]) * 32, bytes([0xFF]) * 32, bytes([0xFF]) * 16, 2**62))


def build(root, src_dir=HERE):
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

    src = os.path.join(src_dir, "race_deposit.sil")
    text = open(src).read()
    consts = {n: int_const(text, n) for n in CONSTANTS}
    bc, c = compile_to(src, PLACEHOLDER, os.path.join(out_dir, "race_deposit.artifact.json"))
    span = c["state_span"]
    if (span["offset"], span["len"]) != (1, STATE_LEN):
        die(f"RaceDeposit state span {span}, expected (1, {STATE_LEN})")
    h = bytes(c["template_hash"])
    with tempfile.TemporaryDirectory() as t:
        for n, probe in enumerate(PROBES):
            pbc, pc = compile_to(src, probe, os.path.join(t, f"probe{n}.artifact.json"))
            if bytes(pc["template_hash"]) != h or pbc[:1] != bc[:1] or pbc[1 + STATE_LEN:] != bc[1 + STATE_LEN:]:
                die(f"the RaceDeposit template changes with its state (probe {n})")
    suffix = bc[1 + STATE_LEN:]
    say(f"2. RaceDeposit {len(bc)} B, state span (1, {STATE_LEN}), suffix {len(suffix)} B, template hash {h.hex()} (same for two probe states); "
        + "; ".join(f"{k} {v}" for k, v in consts.items()))

    art = json.load(open(os.path.join(out_dir, "race_deposit.artifact.json")))["contracts"]["RaceDeposit"]
    manifest = {
        "set": "seal-race-deposit", "version": "1",
        "compiler": {"name": "silverc", "tag": "v1.0.0", "commit": commit},
        "inputs": {"sources": {"race_deposit": {"file": "race/v1/race_deposit.sil", "sha256": sha256(src)}}},
        "constants": consts,
        "raceDeposit": {"templateHash": h.hex(), "bytecodeBytes": len(bc), "stateSpan": {"offset": 1, "length": STATE_LEN},
                        "prefix": bc[:1].hex(), "suffix": {"bytes": len(suffix), "hex": suffix.hex(), "sha256": hashlib.sha256(suffix).hexdigest()},
                        "entries": {name: e["dispatch_tag"] for name, e in sorted(art["entries"].items())}},
    }
    files = {}
    for n in top_files(out_dir):
        p = os.path.join(out_dir, n)
        files[os.path.relpath(p, root)] = sha256(p)
    with open(os.path.join(out_dir, "build-report.txt"), "w") as f:
        f.write("\n".join(log) + "\n")
    files[os.path.relpath(os.path.join(out_dir, "build-report.txt"), root)] = sha256(os.path.join(out_dir, "build-report.txt"))
    manifest["sha256"] = dict(sorted(files.items()))
    with open(os.path.join(out_dir, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
        f.write("\n")
    return manifest


def main():
    args = sys.argv[1:]
    src_dir = os.path.abspath(args[args.index("--src") + 1]) if "--src" in args else HERE
    if "--out" in args:
        root = os.path.abspath(args[args.index("--out") + 1])
        build(root, src_dir)
        print(f"wrote {root}/artifacts (build of {src_dir})")
        return
    if "--check" not in args:
        build(HERE)
        print("wrote race/v1/artifacts/manifest.json")
        return
    with tempfile.TemporaryDirectory() as t:
        build(t)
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
        print("reproducible: race/v1/artifacts rebuild byte for byte")


if __name__ == "__main__":
    main()
