"""Fail-closed tests for the one-time Issue207 production gate."""
from __future__ import annotations

import dataclasses
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "ops" / "cd"))
import issue207_release_gate as gate  # noqa: E402

DONE = datetime(2027, 1, 10, 12, 0, tzinfo=timezone.utc)
# Synthetic: the real values only exist after the backup and rehearsal.
EVIDENCE = gate.Evidence(
    target_commit=gate.REVIEWED_SOURCE_COMMIT,
    backup_sha256="a" * 64,
    rehearsal_sha256="b" * 64,
    backend="ghcr.io/bielxdh3/demanage-backend@sha256:" + "c" * 64,
    frontend="ghcr.io/bielxdh3/demanage-frontend@sha256:" + "d" * 64,
    completed_at=DONE,
)


class Issue207ReleaseGateTests(unittest.TestCase):
    def check(self, **overrides):
        args = dict(
            repo=ROOT, previous=gate.PREVIOUS_COMMIT,
            target=EVIDENCE.target_commit,
            backup_sha256=EVIDENCE.backup_sha256,
            rehearsal_sha256=EVIDENCE.rehearsal_sha256,
            backend=EVIDENCE.backend, frontend=EVIDENCE.frontend,
            now=DONE + timedelta(hours=1), evidence=EVIDENCE,
        )
        args.update(overrides)
        return gate.verify_one_time_issue207_release(**args)

    def test_reviewed_bytes_match_the_guarded_git_diff(self):
        self.assertTrue(self.check())
        self.assertEqual(set(gate.EXPECTED_BLOBS), set(gate.EXPECTED_SENSITIVE_DIFF))
        self.assertEqual(len(gate.EXPECTED_BLOBS), 15)
        self.assertNotIn("backend/entrypoint.sh", gate.EXPECTED_BLOBS)

    def test_only_an_identical_master_commit_stands_in_for_the_live_one(self):
        with mock.patch.object(gate, "MASTER_EQUIVALENT_COMMIT", gate.REVIEWED_SOURCE_COMMIT):
            with self.assertRaisesRegex(RuntimeError, "differ"):
                self.check()
        workflow = (ROOT / ".github/workflows/promote-production.yml").read_text(encoding="utf-8")
        step = workflow.split("- name: Verify master ancestry", 1)[1].split("- name: Resolve both images", 1)[0]
        self.assertIn(gate.MASTER_EQUIVALENT_COMMIT, step)
        self.assertIn('git rev-parse "$PREVIOUS_SHA^{tree}"', step)

    def test_recorded_evidence_is_complete_and_eligible_only_inside_its_window(self):
        recorded = gate.EVIDENCE
        for value in (recorded.backup_sha256, recorded.rehearsal_sha256):
            self.assertRegex(value, r"\A[0-9a-f]{64}\Z")
        for service, image in (("backend", recorded.backend), ("frontend", recorded.frontend)):
            self.assertRegex(image, rf"\Aghcr\.io/bielxdh3/demanage-{service}@sha256:[0-9a-f]{{64}}\Z")
        args = dict(
            target=recorded.target_commit, evidence=recorded,
            backup_sha256=recorded.backup_sha256, rehearsal_sha256=recorded.rehearsal_sha256,
            backend=recorded.backend, frontend=recorded.frontend,
        )
        self.assertTrue(self.check(now=recorded.completed_at + timedelta(hours=1), **args))
        with self.assertRaisesRegex(RuntimeError, "expired"):
            self.check(now=recorded.completed_at + timedelta(hours=49), **args)

    def test_blocked_while_there_is_no_reviewed_evidence(self):
        with self.assertRaisesRegex(RuntimeError, "not been reviewed"):
            self.check(evidence=None)

    def test_other_previous_or_target_is_never_eligible(self):
        for kwargs in ({"previous": "0" * 40}, {"target": "1" * 40}):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(RuntimeError, "exact Issue207"):
                self.check(**kwargs)

    def test_target_must_contain_the_reviewed_source(self):
        older = dataclasses.replace(EVIDENCE, target_commit=gate.PREVIOUS_COMMIT)
        with self.assertRaises(RuntimeError):
            self.check(target=gate.PREVIOUS_COMMIT, evidence=older)

    def test_wrong_or_absent_proof_or_image_is_denied(self):
        for field in ("backup_sha256", "rehearsal_sha256", "backend", "frontend"):
            for value in ("", "f" * 64):
                with self.subTest(field=field, value=value), self.assertRaises(RuntimeError):
                    self.check(**{field: value})

    def test_naive_early_and_expired_clock_is_denied(self):
        for when in (
            datetime(2027, 1, 10, 13, 0),
            DONE - timedelta(seconds=1),
            DONE + timedelta(hours=48, seconds=1),
        ):
            with self.subTest(when=when), self.assertRaises(RuntimeError):
                self.check(now=when)

    def test_workflow_runs_the_gate_only_for_the_live_release_before_the_pointer(self):
        workflow = (ROOT / ".github/workflows/promote-production.yml").read_text(encoding="utf-8")
        self.assertIn(gate.PREVIOUS_COMMIT, workflow)
        self.assertIn("Issue207 proof inputs cannot be reused", workflow)
        self.assertIn("ISSUE207_IMAGE_CHECK_REQUIRED=1", workflow)
        run = workflow.index("python3 ops/cd/issue207_release_gate.py")
        self.assertLess(workflow.index("- name: Resolve both images"), run)
        self.assertLess(run, workflow.index("- name: Prepare exact production pointer bytes"))

    def promote(self, *, diff: bool, backup: str = "", rehearsal: str = ""):
        """Run the workflow's own shell from the live commit on, with git stubbed."""
        workflow = (ROOT / ".github/workflows/promote-production.yml").read_text(encoding="utf-8")
        body = workflow.split('git cat-file -e "$PREVIOUS_SHA^{commit}"', 1)[1]
        body = body.split("- name: Resolve both images", 1)[0]
        inputs = "".join(
            f"{name}=''\n" for name in sorted(set(re.findall(r"REVIEWED_[A-Z0-9_]+", body)))
        )
        script = (
            "set -euo pipefail\n" + inputs
            + f"PREVIOUS_SHA={gate.PREVIOUS_COMMIT}\nTARGET_SHA={'1' * 40}\n"
            + f"REVIEWED_ISSUE207_BACKUP_SHA256='{backup}'\n"
            + f"REVIEWED_ISSUE207_REHEARSAL_SHA256='{rehearsal}'\n"
            + "GITHUB_ENV=github.env\n: > github.env\n"
            + "git() { case \"$1\" in "
            + f"diff) return {int(diff)};; rev-parse) echo tree;; esac; }}\n"
            + textwrap.dedent(body)
        )
        with tempfile.TemporaryDirectory() as tmp:
            run = subprocess.run(
                [shutil.which("bash"), "-s"], input=script.encode(), cwd=tmp,
                capture_output=True, timeout=60,
            )
            flags = (Path(tmp) / "github.env").read_text(encoding="utf-8")
        return run.returncode, "ISSUE207_IMAGE_CHECK_REQUIRED=1" in flags

    def test_the_stand_in_release_always_goes_through_the_issue207_gate(self):
        for diff in (False, True):
            with self.subTest(diff=diff):
                self.assertEqual(self.promote(diff=diff, backup="a", rehearsal="b"), (0, True))
                for proofs in ({}, {"backup": "a"}, {"rehearsal": "b"}):
                    code, _ = self.promote(diff=diff, **proofs)
                    self.assertNotEqual(code, 0, proofs)


if __name__ == "__main__":
    unittest.main()
