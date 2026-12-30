"""Select and verify evidence for the exact checkout used by Contracts CI."""

import json
import os
import re
import subprocess
import sys
from pathlib import Path

SHA = re.compile(r"[0-9a-f]{40}")
PROOF_SHARES = tuple(f"proof-{share}" for share in range(1, 9))
RUNTIME_SUITES = ("host", "programs")
BINARY = "same-gacha-binary"
# Only regular-file edits to prose with no role in the build, tests, or proof conditions.
UNRELATED_DOCS = {b"docs/INDEXING.md", b"docs/SETTLER.md"}


class GateError(ValueError):
    pass


def git(repo, *args):
    return subprocess.check_output(("git", "-C", repo, *args))


def checkout_identity(repo, target):
    if not SHA.fullmatch(target) or target != git(repo, "rev-parse", "HEAD").decode().strip():
        raise GateError("The checkout does not match the workflow target SHA.")
    return {"target": target, "tree": git(repo, "rev-parse", "HEAD^{tree}").decode().strip()}


def unrelated_docs_only(repo, base, target):
    # Missing objects, ambiguous output, and path/type changes take the full-proof path.
    try:
        raw = git(repo, "diff", "--raw", "-z", "--no-renames", "--no-ext-diff",
                  "--ignore-submodules=none", base, target, "--")
    except subprocess.CalledProcessError:
        return False
    records = raw.split(b"\0")
    if len(records) < 3 or records.pop() != b"" or len(records) % 2:
        return False
    return all(
        path in UNRELATED_DOCS
        and metadata.split()[:2] == [b":100644", b"100644"]
        and metadata.endswith(b" M")
        for metadata, path in zip(records[::2], records[1::2], strict=True)
    )


def plan(repo, event_name, target, event, head_ref=""):
    identity = checkout_identity(repo, target)
    if event_name == "pull_request":
        parents = git(repo, "show", "-s", "--format=%P", target).decode().split()
        if len(parents) != 2:
            raise GateError("Expected a two-parent pull request merge candidate.")
        base, head = parents
        pr = event.get("pull_request") or {}
        event_base = (pr.get("base") or {}).get("sha")
        event_head = (pr.get("head") or {}).get("sha")
        if (event_base and base != event_base) or (event_head and head != event_head):
            raise GateError("The merge candidate parents disagree with the event base or head.")
        complete = bool(event_base and event_head and head_ref)
    elif event_name == "push":
        head = target
        base = event.get("before") or ""
        complete = (
            bool(SHA.fullmatch(base))
            and subprocess.run(
                ("git", "-C", repo, "merge-base", "--is-ancestor", base, target),
                check=False, stderr=subprocess.DEVNULL,
            ).returncode == 0
        )
    else:
        raise GateError("Unsupported verification event.")

    docs_only = complete and unrelated_docs_only(repo, base, target)
    return {
        **identity,
        "base": base,
        "head": head,
        "proofs": not docs_only,
        "binary": event_name == "pull_request" and not docs_only
        and (not head_ref or head_ref.casefold().endswith("-gacha-proofs")),
        "reason": (
            "unrelated documentation only" if docs_only
            else "verification-relevant or unclassified diff" if complete
            else "incomplete comparison metadata"
        ),
    }


def verify_current(repo, remote, expected):
    # Read the refs together, including the PR head in case its merge ref has not refreshed yet.
    lines = git(repo, "ls-remote", "--refs", remote, *expected).decode().splitlines()
    actual = dict(tuple(reversed(line.split("\t"))) for line in lines)
    if actual != expected:
        raise GateError("The base or candidate ref moved or vanished. Verify a fresh candidate.")


def read_counts(log):
    match = re.fullmatch(
        r"proofs: passed ([1-9][0-9]*), failed 0, timed out 0, no result 0\n"
        r"mutations: caught ([1-9][0-9]*), missed 0, timed out 0, no result 0\n",
        log,
    )
    if not match:
        raise GateError("The proof runner did not report a complete passing share.")
    return tuple(map(int, match.groups()))


def require_results(selection, jobs):
    required = {
        "target": "success",
        "program": "success",
        "proofs": "success" if selection["proofs"] else "skipped",
        BINARY: "success" if selection["binary"] else "skipped",
    }
    for job, expected in required.items():
        actual = jobs.get(job)
        if actual != expected:
            raise GateError(f"Job {job} must be {expected}. Recorded result is {actual}.")


def manifest_totals(repo):
    rows = [line.split("\t") for line in
            (repo / ".github/gacha-proofs/mutations.tsv").read_text().splitlines()]
    if not rows or any(len(row) != 3 or not all(row) for row in rows):
        raise GateError("The proof manifest is missing or incomplete.")
    return len({row[1] for row in rows}), len(rows)


def verify_receipts(directory, identity, selection, expected_totals):
    required = list(RUNTIME_SUITES)
    if selection["proofs"]:
        required.extend(PROOF_SHARES)
    if selection["binary"]:
        required.append(BINARY)

    proofs = mutations = 0
    for kind in required:
        path = directory / f"release-evidence-{identity['attempt']}-{kind}" / f"{kind}.json"
        if not path.is_file():
            raise GateError(f"Missing release evidence for {kind} in this run attempt.")
        receipt = json.loads(path.read_text())
        if not isinstance(receipt, dict) or any(
            receipt.get(key) != value for key, value in {**identity, "kind": kind}.items()
        ):
            raise GateError(f"Release evidence for {kind} does not match this target and attempt.")
        if kind in PROOF_SHARES:
            counts = [receipt.get("proofs"), receipt.get("mutations")]
            if any(type(count) is not int or count <= 0 for count in counts):
                raise GateError(f"Missing passing proof counts for {kind}.")
            proofs += counts[0]
            mutations += counts[1]

    if (proofs, mutations) != expected_totals:
        raise GateError("Evidence counts do not match the proof and mutation manifest.")
    return proofs, mutations


def main(action, *args):
    repo = Path.cwd()
    target = os.environ["GITHUB_SHA"]
    identity = checkout_identity(repo, target)
    print(f"Target {identity['target']} tree {identity['tree']}", flush=True)
    if action in ("identify", "plan", "accept") and git(repo, "status", "--porcelain"):
        raise GateError("Expected a clean checkout before verifying the target.")
    if action == "identify":
        return

    runner_temp = Path(os.environ["RUNNER_TEMP"])
    identity.update(run=os.environ["GITHUB_RUN_ID"], attempt=os.environ["GITHUB_RUN_ATTEMPT"])
    if action == "record":
        kind, *log = args
        receipt = {**identity, "kind": kind}
        if kind in PROOF_SHARES:
            counts_file, = log
            receipt["proofs"], receipt["mutations"] = read_counts(Path(counts_file).read_text())
        elif kind not in (*RUNTIME_SUITES, BINARY) or log:
            raise GateError("Unknown release evidence kind.")
        (runner_temp / f"{kind}.json").write_text(json.dumps(receipt) + "\n")
        return

    event_name = os.environ["GITHUB_EVENT_NAME"]
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    selection = plan(repo, event_name, target, event, os.environ.get("GITHUB_HEAD_REF", ""))
    print(json.dumps(selection), flush=True)
    if action == "plan":
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
            output.write(f"proofs={str(selection['proofs']).lower()}\n")
            output.write(f"binary={str(selection['binary']).lower()}\n")
            # Only the validated first PR parent is used by the binary comparison.
            if selection["binary"]:
                output.write(f"base={selection['base']}\n")
        return
    if action != "accept":
        raise GateError("Unknown release gate action.")

    require_results(selection, {
        job: detail.get("result") for job, detail in json.loads(os.environ["JOB_RESULTS"]).items()
    })
    if os.environ["EVIDENCE_DOWNLOAD"] != "success":
        raise GateError("Could not download the release evidence.")
    expected_totals = manifest_totals(repo) if selection["proofs"] else (0, 0)
    proofs, mutations = verify_receipts(runner_temp / "release-evidence", identity, selection, expected_totals)

    ref = os.environ["GITHUB_REF"]
    if event_name == "pull_request":
        base_ref = f"refs/heads/{os.environ['GITHUB_BASE_REF']}"
        if not re.fullmatch(r"refs/pull/[1-9][0-9]*/merge", ref) or base_ref == "refs/heads/":
            raise GateError("Missing pull request merge or base ref.")
        head_ref = ref.removesuffix("/merge") + "/head"
        verify_current(repo, "origin", {
            ref: target, head_ref: selection["head"], base_ref: selection["base"],
        })
    elif ref == "refs/heads/main":
        verify_current(repo, "origin", {ref: target})
    else:
        raise GateError("Expected a main push.")

    summary = (
        f"Accepted target `{target}`, tree `{identity['tree']}`.\n\n"
        f"- Compared base `{selection['base'] or 'unavailable'}` and head `{selection['head']}`.\n"
        f"- Runtime suites passed.\n"
        f"- Proofs passed: {proofs}. Mutations detected: {mutations}. "
        f"Selection: {selection['reason']}.\n"
        f"- SBF binary comparison required: {selection['binary']}.\n"
    )
    print(summary)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
        output.write(summary)


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Release gate: {error}")
