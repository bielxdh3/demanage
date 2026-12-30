"""Fail-closed tests for the one-time Issue207 production gate."""
from __future__ import annotations

import hashlib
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

AUTHORIZED_AT = datetime(2027, 1, 10, 12, 0, tzinfo=timezone.utc)
EVIDENCE = gate.Evidence(
    target_commit=gate.TARGET_COMMIT,
    backup_sha256="a" * 64,
    rehearsal_sha256="b" * 64,
    live_migration_sha256="e" * 64,
    backend="ghcr.io/bielxdh3/demanage-backend@sha256:" + "c" * 64,
    frontend="ghcr.io/bielxdh3/demanage-frontend@sha256:" + "d" * 64,
    authorized_at=AUTHORIZED_AT,
)


class Issue207ReleaseGateTests(unittest.TestCase):
    def check(self, **overrides):
        args = dict(
            repo=ROOT,
            previous=gate.PREVIOUS_COMMIT,
            target=EVIDENCE.target_commit,
            backup_sha256=EVIDENCE.backup_sha256,
            rehearsal_sha256=EVIDENCE.rehearsal_sha256,
            live_migration_sha256=EVIDENCE.live_migration_sha256,
            backend=EVIDENCE.backend,
            frontend=EVIDENCE.frontend,
            now=AUTHORIZED_AT + timedelta(hours=1),
            evidence=EVIDENCE,
        )
        args.update(overrides)
        return gate.verify_one_time_issue207_release(**args)

    def test_reviewed_sensitive_diff_is_exactly_the_migration_and_schema(self):
        self.assertTrue(self.check())
        self.assertEqual(gate.PREVIOUS_COMMIT, "39f00c0e793e93caac1252d5a5631911808b7ee6")
        self.assertEqual(gate.TARGET_COMMIT, "347bd5c88645626fdb28cf376a4cfce387f3c9e7")
        self.assertEqual(gate.EXPECTED_SENSITIVE_DIFF, {
            "backend/prisma/migrations/20261229153000_virki_idp/migration.sql": "A",
            "backend/prisma/schema.prisma": "M",
        })
        self.assertEqual(gate.EXPECTED_BLOBS, {
            "backend/prisma/migrations/20261229153000_virki_idp/migration.sql":
                "235191d2e1a0abc5d5961f0d96116e700e720ce9",
            "backend/prisma/schema.prisma": "5d0bd5bdd2e4f5d52eb00d84b27f8ef77702bd5c",
        })
        migration = "backend/prisma/migrations/20261229153000_virki_idp/migration.sql"
        self.assertEqual(
            hashlib.sha256((ROOT / migration).read_bytes()).hexdigest(),
            "dd88cbae4760043b2c49f022fe937d42a14b9c4613c99e07b1488cc79894c0ed",
        )

    def test_recorded_evidence_has_exact_sha256_and_immutable_images(self):
        recorded = gate.EVIDENCE
        self.assertEqual(recorded.target_commit, "347bd5c88645626fdb28cf376a4cfce387f3c9e7")
        self.assertEqual(recorded.authorized_at, datetime(2026, 12, 30, 13, 5, 20, tzinfo=timezone.utc))
        self.assertEqual(recorded.backup_sha256,
                         "3246e661e47a0fc3c67cc3566c7401d1075922fa5696aeaa0ade720f24ecf9eb")
        self.assertEqual(recorded.rehearsal_sha256,
                         "6200bf31a545ad1b8bc48608a9ba612d943b3ab3afa843d6f266b87ca388edd4")
        self.assertEqual(recorded.live_migration_sha256,
                         "9d39eaccf26109230e4dbcd02d3edb0a60a7374ce37e7a8ae1a363fb88b3c094")
        self.assertEqual(recorded.backend,
                         "ghcr.io/bielxdh3/demanage-backend@sha256:"
                         "94945ec1de1c18404419238241e617400b94303b312afb692e257217670135c7")
        self.assertEqual(recorded.frontend,
                         "ghcr.io/bielxdh3/demanage-frontend@sha256:"
                         "535456e2324106f3d2223a5d6ade7d23fdcdc273c645f1027dcd02ccdb4eb184")
        for value in (
            recorded.backup_sha256,
            recorded.rehearsal_sha256,
            recorded.live_migration_sha256,
        ):
            self.assertRegex(value, r"\A[0-9a-f]{64}\Z")
        for service, image in (("backend", recorded.backend), ("frontend", recorded.frontend)):
            self.assertRegex(image, rf"\Aghcr\.io/bielxdh3/demanage-{service}@sha256:[0-9a-f]{{64}}\Z")

    def test_recorded_evidence_is_eligible_only_for_its_48_hour_window(self):
        recorded = gate.EVIDENCE
        args = dict(
            repo=ROOT,
            previous=gate.PREVIOUS_COMMIT,
            target=recorded.target_commit,
            backup_sha256=recorded.backup_sha256,
            rehearsal_sha256=recorded.rehearsal_sha256,
            live_migration_sha256=recorded.live_migration_sha256,
            backend=recorded.backend,
            frontend=recorded.frontend,
            evidence=recorded,
        )
        with mock.patch.object(gate, "_git", return_value=b"tree"), \
                mock.patch.object(gate, "verify_exact_sensitive_diff"):
            self.assertTrue(gate.verify_one_time_issue207_release(
                **args, now=recorded.authorized_at,
            ))
            self.assertTrue(gate.verify_one_time_issue207_release(
                **args, now=recorded.authorized_at + timedelta(hours=48),
            ))
            with self.assertRaisesRegex(RuntimeError, "window"):
                gate.verify_one_time_issue207_release(
                    **args, now=recorded.authorized_at + timedelta(hours=48, microseconds=1),
                )

    def test_release_is_blocked_without_reviewed_evidence(self):
        with self.assertRaisesRegex(RuntimeError, "not been reviewed"):
            self.check(evidence=None)

    def test_other_previous_or_target_is_never_eligible(self):
        for kwargs in ({"previous": "0" * 40}, {"target": "1" * 40}):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(RuntimeError, "exact Issue207"):
                self.check(**kwargs)

    def test_wrong_or_absent_proof_or_image_is_denied(self):
        for field in (
            "backup_sha256", "rehearsal_sha256", "live_migration_sha256", "backend", "frontend",
        ):
            for value in ("", "f" * 64):
                with self.subTest(field=field, value=value), self.assertRaises(RuntimeError):
                    self.check(**{field: value})

    def test_naive_early_and_expired_clock_is_denied(self):
        for when in (
            datetime(2027, 1, 10, 12, 0),
            AUTHORIZED_AT - timedelta(microseconds=1),
            AUTHORIZED_AT + timedelta(hours=48, microseconds=1),
        ):
            with self.subTest(when=when), self.assertRaises(RuntimeError):
                self.check(now=when)

    def test_ancestry_and_exact_sensitive_diff_fail_closed(self):
        with mock.patch.object(gate, "_git", side_effect=RuntimeError("bad ancestry")):
            with self.assertRaisesRegex(RuntimeError, "bad ancestry"):
                self.check()
        with mock.patch.object(
            gate, "verify_exact_sensitive_diff", side_effect=RuntimeError("changed sensitive diff")
        ):
            with self.assertRaisesRegex(RuntimeError, "changed sensitive diff"):
                self.check()

    def test_workflow_runs_the_gate_after_both_images_and_before_the_pointer(self):
        workflow = (ROOT / ".github/workflows/promote-production.yml").read_text(encoding="utf-8")
        self.assertIn(gate.PREVIOUS_COMMIT, workflow)
        self.assertIn(gate.TARGET_COMMIT, workflow)
        self.assertIn("REVIEWED_ISSUE207_LIVE_MIGRATION_SHA256", workflow)
        self.assertIn("Issue207 proof inputs cannot be reused on another release", workflow)
        self.assertIn("ISSUE207_IMAGE_CHECK_REQUIRED=1", workflow)
        run = workflow.index("python3 ops/cd/issue207_release_gate.py")
        self.assertIn('--live-migration-sha256 "$REVIEWED_ISSUE207_LIVE_MIGRATION_SHA256"', workflow)
        self.assertLess(workflow.index("- name: Resolve both images"), run)
        self.assertLess(run, workflow.index("- name: Prepare exact production pointer bytes"))
        self.assertIn(
            "Migrations, entrypoint or base Compose changed; production promotion blocked.", workflow,
        )

    def promote(
        self,
        *,
        diff: bool,
        previous: str = gate.PREVIOUS_COMMIT,
        target: str = gate.TARGET_COMMIT,
        backup: str = "",
        rehearsal: str = "",
        live_migration: str = "",
    ):
        """Run the workflow's verification shell with Git stubbed."""
        workflow = (ROOT / ".github/workflows/promote-production.yml").read_text(encoding="utf-8")
        body = workflow.split('git cat-file -e "$PREVIOUS_SHA^{commit}"', 1)[1]
        body = body.split("- name: Resolve both images", 1)[0]
        inputs = "".join(
            f"{name}=''\n" for name in sorted(set(re.findall(r"REVIEWED_[A-Z0-9_]+", body)))
        )
        script = (
            "set -euo pipefail\n" + inputs
            + f"PREVIOUS_SHA={previous}\nTARGET_SHA={target}\n"
            + f"REVIEWED_ISSUE207_BACKUP_SHA256='{backup}'\n"
            + f"REVIEWED_ISSUE207_REHEARSAL_SHA256='{rehearsal}'\n"
            + f"REVIEWED_ISSUE207_LIVE_MIGRATION_SHA256='{live_migration}'\n"
            + "GITHUB_ENV=github.env\n: > github.env\n"
            + "git() { case \"$1\" in "
            + f"diff) return {int(diff)};; rev-parse) echo tree;; merge-base) return 0;; esac; }}\n"
            + textwrap.dedent(body)
        )
        with tempfile.TemporaryDirectory() as tmp:
            run = subprocess.run(
                [shutil.which("bash"), "-s"], input=script.encode(), cwd=tmp,
                capture_output=True, timeout=60,
            )
            flags = (Path(tmp) / "github.env").read_text(encoding="utf-8")
        output = (run.stdout + run.stderr).decode("utf-8", errors="replace")
        return run.returncode, "ISSUE207_IMAGE_CHECK_REQUIRED=1" in flags, output

    def test_workflow_requires_all_proofs_for_only_the_exact_release_pair(self):
        proofs = {"backup": "a" * 64, "rehearsal": "b" * 64, "live_migration": "e" * 64}
        self.assertEqual(self.promote(diff=True, **proofs)[:2], (0, True))
        code, required, _ = self.promote(diff=True)
        self.assertNotEqual(code, 0)
        self.assertFalse(required)
        for missing in proofs:
            with self.subTest(missing=missing):
                incomplete = dict(proofs)
                incomplete[missing] = ""
                code, required, _ = self.promote(diff=True, **incomplete)
                self.assertNotEqual(code, 0)
                self.assertFalse(required)
        for pair in (
            ("0" * 40, gate.TARGET_COMMIT),
            ("13f860b851d1e2a8ae8789bfe2aeb99909d73be4", gate.TARGET_COMMIT),
            (gate.PREVIOUS_COMMIT, "1" * 40),
        ):
            with self.subTest(pair=pair):
                code, required, output = self.promote(
                    diff=True, previous=pair[0], target=pair[1], **proofs,
                )
                self.assertNotEqual(code, 0)
                self.assertFalse(required)
                self.assertIn("Issue207 proof inputs cannot be reused on another release", output)


if __name__ == "__main__":
    unittest.main()
