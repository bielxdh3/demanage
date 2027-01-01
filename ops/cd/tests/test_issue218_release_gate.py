"""Fail-closed tests for the one-time Issue218 production gate."""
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
import issue218_release_gate as gate  # noqa: E402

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


class Issue218ReleaseGateTests(unittest.TestCase):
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
        return gate.verify_one_time_issue218_release(**args)

    def test_reviewed_sensitive_diff_is_exactly_the_migration_schema_and_compose(self):
        self.assertTrue(self.check())
        self.assertEqual(gate.PREVIOUS_COMMIT, "347bd5c88645626fdb28cf376a4cfce387f3c9e7")
        self.assertEqual(gate.TARGET_COMMIT, "59efe556dc9bd7d20e8341e376305fadcba24b86")
        self.assertEqual(gate.EXPECTED_SENSITIVE_DIFF, {
            "backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql": "A",
            "backend/prisma/schema.prisma": "M",
            "docker-compose.prod.yml": "M",
        })
        self.assertEqual(gate.EXPECTED_BLOBS, {
            "backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql":
                "94fa038961c0b4d8bb2c5b9db354b2413eb2a7b1",
            "backend/prisma/schema.prisma": "0c2acfc9793cc1b9f4c256b367f90d59d7508949",
            "docker-compose.prod.yml": "2d9bb67dbd608d7f81ffb33a8cf5bf1535438fa0",
        })
        self.assertNotIn("backend/entrypoint.sh", gate.EXPECTED_BLOBS)
        self.assertNotIn("backend/prisma.config.ts", gate.EXPECTED_BLOBS)
        migration = "backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql"
        self.assertEqual(
            hashlib.sha256((ROOT / migration).read_bytes()).hexdigest(),
            "55fdc563d913db897c07104eadeef4453b42d2ef16555e8e358a9aa84a5cc9df",
        )

    def test_recorded_evidence_pins_the_reviewed_server_proofs(self):
        self.assertEqual(gate.EVIDENCE.backup_sha256, "5ee0187009fbf1833be1ad3f7ab241c6d2fd36cf8cec7dda97d30007b4e62cde")
        self.assertEqual(gate.EVIDENCE.rehearsal_sha256, "2998c23d0b1facabbc0d17fd5fe5d86f077c2b2ad4fd714675ef02f1c1d6dc86")
        self.assertEqual(gate.EVIDENCE.live_migration_sha256, "c9f6c126f998c0216700adec3d8a12f18188e2ecfe071ea315b04a3f173a23e7")
        self.assertEqual(gate.EVIDENCE.backend, "ghcr.io/bielxdh3/demanage-backend@sha256:15b365bbd5f200b4b717ee3e1a6b9d3f3aab7984dc2bc2fddd96736bff469521")
        self.assertEqual(gate.EVIDENCE.frontend, "ghcr.io/bielxdh3/demanage-frontend@sha256:011e727c8ebbb6d95d872cfb4227ec3ee30d5692648466ed82921afd185c4a9e")
        self.assertEqual(gate.EVIDENCE.authorized_at, datetime(2027, 1, 1, 9, 2, tzinfo=timezone.utc))

    def test_missing_evidence_stays_closed(self):
        with self.assertRaisesRegex(RuntimeError, "not been reviewed"):
            self.check(evidence=None)

    def test_synthetic_evidence_is_eligible_only_for_its_48_hour_window(self):
        args = dict(
            repo=ROOT,
            previous=gate.PREVIOUS_COMMIT,
            target=EVIDENCE.target_commit,
            backup_sha256=EVIDENCE.backup_sha256,
            rehearsal_sha256=EVIDENCE.rehearsal_sha256,
            live_migration_sha256=EVIDENCE.live_migration_sha256,
            backend=EVIDENCE.backend,
            frontend=EVIDENCE.frontend,
            evidence=EVIDENCE,
        )
        with mock.patch.object(gate, "_git", return_value=b"tree"), \
                mock.patch.object(gate, "verify_exact_sensitive_diff"):
            self.assertTrue(gate.verify_one_time_issue218_release(
                **args, now=AUTHORIZED_AT,
            ))
            self.assertTrue(gate.verify_one_time_issue218_release(
                **args, now=AUTHORIZED_AT + timedelta(hours=48),
            ))
            with self.assertRaisesRegex(RuntimeError, "window"):
                gate.verify_one_time_issue218_release(
                    **args, now=AUTHORIZED_AT + timedelta(hours=48, microseconds=1),
                )

    def test_other_previous_or_target_is_never_eligible(self):
        for kwargs in ({"previous": "0" * 40}, {"target": "1" * 40}):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(RuntimeError, "exact Issue218"):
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
        self.assertIn("REVIEWED_ISSUE218_BACKUP_SHA256", workflow)
        self.assertIn("REVIEWED_ISSUE218_REHEARSAL_SHA256", workflow)
        self.assertIn("REVIEWED_ISSUE218_LIVE_MIGRATION_SHA256", workflow)
        self.assertIn("Issue218 proof inputs cannot be reused on another release", workflow)
        self.assertIn("ISSUE218_IMAGE_CHECK_REQUIRED=1", workflow)
        run = workflow.index("python3 ops/cd/issue218_release_gate.py")
        self.assertIn('--backup-sha256 "$REVIEWED_ISSUE218_BACKUP_SHA256"', workflow)
        self.assertIn('--rehearsal-sha256 "$REVIEWED_ISSUE218_REHEARSAL_SHA256"', workflow)
        self.assertIn('--live-migration-sha256 "$REVIEWED_ISSUE218_LIVE_MIGRATION_SHA256"', workflow)
        self.assertLess(workflow.index("- name: Resolve both images"), run)
        self.assertLess(run, workflow.index("- name: Prepare exact production pointer bytes"))
        self.assertIn(
            "Migrations, entrypoint or base Compose changed; production promotion blocked.", workflow,
        )

    def test_runbook_drains_writers_and_confirms_zero_client_sessions(self):
        runbook = (ROOT / "docs/issue218-production-release.md").read_text(encoding="utf-8")
        self.assertNotIn('docker pause "$BACKEND_CONTAINER"', runbook)
        self.assertNotIn('docker unpause "$BACKEND_CONTAINER"', runbook)
        self.assertIn("wait_no_other_db_clients()", runbook)
        self.assertIn("backend_type = 'client backend'", runbook)
        self.assertIn('docker stop -t 30 "$BACKEND_CONTAINER"', runbook)
        self.assertIn('docker start "$BACKEND_CONTAINER"', runbook)
        self.assertIn('diff -u "$WORKDIR/before.json" "$WORKDIR/before-after-dump.json"', runbook)
        self.assertIn('> "$WORKDIR/live-before.json"', runbook)
        self.assertIn('> "$WORKDIR/live-after.json"', runbook)
        self.assertIn('live-before.dump', runbook)
        self.assertIn("wait_backend_healthy()", runbook)

    def test_runbook_recovers_failed_migration_and_rehearses_failure(self):
        runbook = (ROOT / "docs/issue218-production-release.md").read_text(encoding="utf-8")
        self.assertIn("recover_failed_migration()", runbook)
        self.assertNotIn("trap restart_backend", runbook)
        self.assertIn("P3009", runbook)
        self.assertIn("failed-ledger.json", runbook)
        self.assertIn("failed-schema.json", runbook)
        self.assertIn("live-recovered.json", runbook)
        self.assertIn("PG_FAIL", runbook)
        self.assertIn("rehearsal-failure-prisma.log", runbook)
        self.assertIn("rehearsal-recovered.json", runbook)
        self.assertIn("issue218-fail-old", runbook)
        self.assertIn('docker exec issue218-fail-old node -e', runbook)
        recovery = runbook.split("recover_failed_migration() {", 1)[1].split("\n}\n", 1)[0]
        self.assertIn("demanage_recover_issue218", recovery)
        # The live failed database is kept under another name, never dropped.
        self.assertNotIn("'DROP DATABASE demanage'", recovery)
        swap = recovery.index("'ALTER DATABASE demanage RENAME TO demanage_failed_218'")
        self.assertLess(recovery.index('pg_restore -U demanage -d "$recovery_db"'), swap)
        self.assertLess(recovery.index("live-recovered.json"), swap)
        self.assertIn("ALTER DATABASE", recovery)
        self.assertIn("RENAME TO demanage", recovery)
        failure_rehearsal = runbook.split(
            "### Ensaio da falha da migration e da recuperação", 1
        )[1].split("### Recibo do ensaio", 1)[0]
        recovery_start = failure_rehearsal.index("RECOVERY_DB=")
        rehearsal_drop = failure_rehearsal.index("'DROP DATABASE demanage'", recovery_start)
        self.assertIn("pg_restore", failure_rehearsal[recovery_start:rehearsal_drop])
        rollback = runbook.split("## 6. Voltar atrás", 1)[1]
        rollback_start = rollback.index("RECOVERY_DB=")
        rollback_drop = rollback.index("'DROP DATABASE demanage'", rollback_start)
        self.assertIn("pg_restore", rollback[rollback_start:rollback_drop])

    def test_runbook_passes_only_db_credential_to_migration_container(self):
        runbook = (ROOT / "docs/issue218-production-release.md").read_text(encoding="utf-8")
        self.assertIn('POSTGRES_PASSWORD="$DB_PASSWORD" docker run', runbook)
        self.assertIn("-e POSTGRES_PASSWORD", runbook)
        self.assertNotIn("--env-file", runbook)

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
            + f"REVIEWED_ISSUE218_BACKUP_SHA256='{backup}'\n"
            + f"REVIEWED_ISSUE218_REHEARSAL_SHA256='{rehearsal}'\n"
            + f"REVIEWED_ISSUE218_LIVE_MIGRATION_SHA256='{live_migration}'\n"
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
        return run.returncode, "ISSUE218_IMAGE_CHECK_REQUIRED=1" in flags, output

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
            (gate.PREVIOUS_COMMIT, "1" * 40),
            ("39f00c0e793e93caac1252d5a5631911808b7ee6", gate.PREVIOUS_COMMIT),
        ):
            with self.subTest(pair=pair):
                code, _, output = self.promote(
                    diff=True, previous=pair[0], target=pair[1], **proofs,
                )
                self.assertNotEqual(code, 0)
                self.assertIn("Issue218 proof inputs cannot be reused on another release", output)


if __name__ == "__main__":
    unittest.main()