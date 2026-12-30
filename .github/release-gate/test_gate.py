import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from gate import GateError, plan, read_counts, require_results, verify_current, verify_receipts


class TargetPlanTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.invalid")
        self.base = self.commit("docs/INDEXING.md", "Original docs")

    def git(self, *args):
        return subprocess.check_output(("git", "-C", self.repo, *args), text=True).strip()

    def commit(self, path, text):
        path = self.repo / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", "Fixture")
        return self.git("rev-parse", "HEAD")

    def test_proof_relevant_changes_require_proofs(self):
        for path in (
            "programs/gacha/src/settlement.rs",
            "programs/payments/src/lib.rs",
            "Cargo.lock",
            ".github/gacha-proofs/verify-harness.sh",
            ".github/workflows/check.yml",
            "scripts/build-sbf.sh",
            "docs/unclassified.md",
        ):
            with self.subTest(path=path):
                self.git("checkout", "-q", "--detach", self.base)
                target = self.commit(path, "Changed")
                result = plan(self.repo, "push", target, {"before": self.base})
                self.assertTrue(result["proofs"])

    def test_only_unrelated_docs_can_skip_proofs(self):
        target = self.commit("docs/INDEXING.md", "Updated docs")
        self.assertFalse(plan(self.repo, "push", target, {"before": self.base})["proofs"])
        self.assertTrue(plan(self.repo, "push", target, {})["proofs"])
        self.assertTrue(plan(self.repo, "push", target, {"before": "0" * 40})["proofs"])

    def test_docs_path_with_changed_git_mode_requires_proofs(self):
        self.git("update-index", "--chmod=+x", "docs/INDEXING.md")
        self.git("commit", "-qm", "Executable documentation path")
        target = self.git("rev-parse", "HEAD")
        self.assertTrue(plan(self.repo, "push", target, {"before": self.base})["proofs"])

    def test_pr_uses_the_merge_candidate_and_its_actual_parents(self):
        self.git("checkout", "-qb", "topic-gacha-proofs")
        head = self.commit("docs/INDEXING.md", "Topic docs")
        self.git("checkout", "-q", "main")
        base = self.commit("Cargo.lock", "New base dependence")
        self.git("merge", "-q", "--no-ff", "topic-gacha-proofs")
        merge = self.git("rev-parse", "HEAD")
        event = {"pull_request": {"base": {"sha": base}, "head": {"sha": head}}}
        result = plan(self.repo, "pull_request", merge, event, "topic-gacha-proofs")
        self.assertEqual((merge, base, head), (result["target"], result["base"], result["head"]))
        self.assertFalse(result["proofs"])
        self.assertTrue(plan(self.repo, "pull_request", merge, {}, "topic-gacha-proofs")["binary"])
        with self.assertRaisesRegex(GateError, "checkout"):
            plan(self.repo, "pull_request", head, event)
        with self.assertRaisesRegex(GateError, "parents"):
            plan(self.repo, "pull_request", merge, {"pull_request": {"base": {"sha": self.base}}})

    def test_mixed_case_proof_branch_requires_binary_comparison(self):
        branch = "topic-GaChA-PrOoFs"
        self.git("checkout", "-qb", branch)
        head = self.commit("programs/gacha/src/settlement.rs", "Synthetic proof-relevant change")
        self.git("checkout", "-q", "main")
        self.git("merge", "-q", "--no-ff", branch)
        target = self.git("rev-parse", "HEAD")
        event = {"pull_request": {"base": {"sha": self.base}, "head": {"sha": head}}}
        selection = plan(self.repo, "pull_request", target, event, branch)
        self.assertTrue(selection["binary"])
        passing_jobs = {"target": "success", "program": "success", "proofs": "success"}
        require_results(selection, {**passing_jobs, "same-gacha-binary": "success"})
        for jobs in (passing_jobs, {**passing_jobs, "same-gacha-binary": "skipped"}):
            with self.subTest(jobs=jobs), self.assertRaisesRegex(GateError, "same-gacha-binary"):
                require_results(selection, jobs)

    def test_gate_rejects_a_moved_base_or_replaced_merge_ref(self):
        target = self.commit("docs/INDEXING.md", "Current")
        verify_current(self.repo, ".", {"refs/heads/main": target})
        self.commit("docs/INDEXING.md", "Moved")
        with self.assertRaisesRegex(GateError, "moved"):
            verify_current(self.repo, ".", {"refs/heads/main": target})
        with self.assertRaisesRegex(GateError, "moved"):
            verify_current(self.repo, ".", {"refs/pull/123/merge": target})


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.identity = {"target": "a" * 40, "tree": "b" * 40, "run": "123", "attempt": "1"}
        self.plan = {"proofs": True, "binary": False}
        for kind in ("host", "programs"):
            self.receipt(kind)
        for share in range(1, 9):
            self.receipt(f"proof-{share}", proofs=3, mutations=6)

    def receipt(self, kind, **overrides):
        path = self.root / f"release-evidence-1-{kind}" / f"{kind}.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps({**self.identity, "kind": kind, **overrides}))
        return path

    def test_every_required_result_and_complete_proof_counts(self):
        require_results(self.plan, {
            "target": "success", "program": "success", "proofs": "success", "same-gacha-binary": "skipped"
        })
        self.assertEqual((24, 48), verify_receipts(self.root, self.identity, self.plan, (24, 48)))
        with self.assertRaisesRegex(GateError, "counts"):
            verify_receipts(self.root, self.identity, self.plan, (25, 48))

    def test_failure_timeout_and_skip_cannot_satisfy_required_job(self):
        for status in (None, "failure", "cancelled", "timed_out", "skipped"):
            with self.subTest(status=status), self.assertRaisesRegex(GateError, "proofs"):
                require_results(self.plan, {
                    "target": "success", "program": "success", "proofs": status, "same-gacha-binary": "skipped"
                })

    def test_absent_success_evidence_is_rejected(self):
        self.receipt("proof-8", proofs=3, mutations=6).unlink()
        with self.assertRaisesRegex(GateError, "proof-8"):
            verify_receipts(self.root, self.identity, self.plan, (24, 48))

    def test_docs_only_still_requires_both_runtime_suites(self):
        selection = {"proofs": False, "binary": False}
        results = {"target": "success", "program": "success", "proofs": "skipped", "same-gacha-binary": "skipped"}
        require_results(selection, results)
        self.assertEqual((0, 0), verify_receipts(self.root, self.identity, selection, (0, 0)))
        self.receipt("programs").unlink()
        with self.assertRaisesRegex(GateError, "programs"):
            verify_receipts(self.root, self.identity, selection, (0, 0))

    def test_proof_only_branch_needs_the_binary_receipt(self):
        with self.assertRaisesRegex(GateError, "same-gacha-binary"):
            verify_receipts(self.root, self.identity, {"proofs": True, "binary": True}, (24, 48))

    def test_old_attempt_wrong_commit_or_wrong_tree_cannot_substitute(self):
        for field, value in (("target", "c" * 40), ("tree", "d" * 40), ("attempt", "2")):
            with self.subTest(field=field):
                self.receipt("proof-8", proofs=3, mutations=6, **{field: value})
                with self.assertRaisesRegex(GateError, "proof-8"):
                    verify_receipts(self.root, self.identity, self.plan, (24, 48))

    def test_synthetic_specification_failure_or_incomplete_output_cannot_issue_receipt(self):
        good_proofs = "proofs: passed 3, failed 0, timed out 0, no result 0"
        good_mutations = "mutations: caught 6, missed 0, timed out 0, no result 0"
        self.assertEqual((3, 6), read_counts(f"{good_proofs}\n{good_mutations}\n"))
        for output in (
            good_proofs,
            f"proofs: passed not shown, failed at least 1, timed out 0, no result 0\n{good_mutations}",
            f"{good_proofs}\nmutations: caught not shown, missed at least 1, timed out 0, no result 0",
            f"{good_proofs}\nmutations: caught 5, missed 0, timed out 1, no result 0",
        ):
            with self.subTest(output=output), self.assertRaisesRegex(GateError, "proof runner"):
                read_counts(output)
