"""Exact, one-time Issue207 production promotion witness.

Eligibility only: cannot approve production, alter GitHub's protected
environment, or bypass the Debian pull-only deploy agent. The guarded bytes are
reviewed here. EVIDENCE names the one release, images, backup and rehearsal that
are eligible; anything else, or anything after it expires, is blocked. The installation runbook is kept in the operator's private
infrastructure; the generic steps are in docs/database-migrations.md.
"""

from __future__ import annotations

import argparse
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from issue87_release_gate import _git, verify_exact_sensitive_diff

PREVIOUS_COMMIT = "13f860b851d1e2a8ae8789bfe2aeb99909d73be4"
# The 2026-11-23 history rewrite left the live commit outside master. This master
# commit has the identical tree; it stands in for the live one in ancestry checks.
# Keep branch backup/master-before-codex-coauthor-20261123 until the release is
# published: the workflow finds the live commit through it.
MASTER_EQUIVALENT_COMMIT = "65a92946837354ffb689a47d877b5fadd69ba535"
# Commit whose guarded files were reviewed; the target must descend from it.
REVIEWED_SOURCE_COMMIT = "96a4e4874e2039f264d6f97546ff63f77418f303"
EVIDENCE_LIFETIME = timedelta(hours=48)

EXPECTED_SENSITIVE_DIFF = {
    "backend/prisma/migrations/20261216170000_open_finance_local_demo/migration.sql": "A",
    "backend/prisma/migrations/20261216230000_statement_import_idempotency/migration.sql": "A",
    "backend/prisma/migrations/20261217055300_statement_payment_import_key/migration.sql": "A",
    "backend/prisma/migrations/20261217120000_statement_receipt_import_key/migration.sql": "A",
    "backend/prisma/migrations/20261221120000_virki_oidc_sso/migration.sql": "A",
    "backend/prisma/migrations/20261221130000_open_finance_provider_foundation/migration.sql": "A",
    "backend/prisma/migrations/20261221130100_open_finance_audit_index_name/migration.sql": "A",
    "backend/prisma/migrations/20261222120000_open_finance_connection_state/migration.sql": "A",
    "backend/prisma/migrations/20261223193500_open_finance_connection_revision/migration.sql": "A",
    "backend/prisma/migrations/20261223221500_virki_passwordless_accounts/migration.sql": "A",
    "backend/prisma/migrations/20261224000000_open_finance_consent_checked_at/migration.sql": "A",
    "backend/prisma/migrations/20261224000100_open_finance_consent_check_completion/migration.sql": "A",
    "backend/prisma/migrations/20261224000200_open_finance_resources_pending/migration.sql": "A",
    "backend/prisma/schema.prisma": "M",
    "docker-compose.prod.yml": "M",
}
EXPECTED_BLOBS = {
    "backend/prisma/migrations/20261216170000_open_finance_local_demo/migration.sql":
        "c9c1ed331cf225aa5e0b74c2651ececae8f56138",
    "backend/prisma/migrations/20261216230000_statement_import_idempotency/migration.sql":
        "2e56d09570baa18ff1c01d5b5431b9e4163e9f5e",
    "backend/prisma/migrations/20261217055300_statement_payment_import_key/migration.sql":
        "3c494b0a40b8138a56deb6b5e1b8c4ea4ca2ff3b",
    "backend/prisma/migrations/20261217120000_statement_receipt_import_key/migration.sql":
        "800968699383bae8ff2f8248960bda532f7ff0ec",
    "backend/prisma/migrations/20261221120000_virki_oidc_sso/migration.sql":
        "b596ebc32cadb1ee416c7420de5ab1eba5f41812",
    "backend/prisma/migrations/20261221130000_open_finance_provider_foundation/migration.sql":
        "3656a3616b4493a900b631227420f2f83263436c",
    "backend/prisma/migrations/20261221130100_open_finance_audit_index_name/migration.sql":
        "c2902bbf78b42dfb18d9587cfe8cbae261b6beab",
    "backend/prisma/migrations/20261222120000_open_finance_connection_state/migration.sql":
        "22b220906327877633dbb20db05269415155325f",
    "backend/prisma/migrations/20261223193500_open_finance_connection_revision/migration.sql":
        "23d1db2e864828d7de769e88ea66b812de243d44",
    "backend/prisma/migrations/20261223221500_virki_passwordless_accounts/migration.sql":
        "b97eef6ab8cec1fee56355db6c71c09595aec3d2",
    "backend/prisma/migrations/20261224000000_open_finance_consent_checked_at/migration.sql":
        "fe9c58d832eef869524ed75acd013e42f9308dff",
    "backend/prisma/migrations/20261224000100_open_finance_consent_check_completion/migration.sql":
        "4629e12058879db05468288fb2db5ffd8d6d9ef9",
    "backend/prisma/migrations/20261224000200_open_finance_resources_pending/migration.sql":
        "831364116c2f92c4d5093761077113906dbffaf3",
    "backend/prisma/schema.prisma":
        "424d7fa731d8959de0e14f1d178ce92b2782e869",
    "docker-compose.prod.yml":
        "8902bc751e45b138c3befaf0b37c4b99ced9a87b",
}


@dataclass(frozen=True)
class Evidence:
    target_commit: str
    backup_sha256: str
    rehearsal_sha256: str
    backend: str
    frontend: str
    completed_at: datetime  # timezone-aware, when the rehearsal finished


# Recorded from the production backup and the isolated rehearsal of 2026-12-29 UTC.
# Valid for 48 hours from completed_at; one release only.
EVIDENCE: Evidence | None = Evidence(
    target_commit="39f00c0e793e93caac1252d5a5631911808b7ee6",
    backup_sha256="c8b56facd114a0ebc2ee9fa117a4195ee05054947d02addae1525c766d6020ef",
    rehearsal_sha256="33a5524128ee30e1722a249b16b2c1e61158f1fb27ec830b03d830942cfb9d75",
    backend="ghcr.io/bielxdh3/demanage-backend@sha256:cea256f83c80a24a334a85cea68d050cce551e0730f7f7c34f97f3a1ceb0c205",
    frontend="ghcr.io/bielxdh3/demanage-frontend@sha256:954401bbab436a8a544c2bee572b3fd77ad015105ffb2500f86ae7f26713443d",
    completed_at=datetime(2026, 12, 29, 0, 3, tzinfo=timezone.utc),
)


def verify_one_time_issue207_release(
    *, repo: Path, previous: str, target: str,
    backup_sha256: str, rehearsal_sha256: str,
    backend: str, frontend: str,
    now: datetime | None = None, evidence: Evidence | None = None,
) -> bool:
    if evidence is None:
        raise RuntimeError("Issue207 backup and rehearsal evidence has not been reviewed")
    if (previous, target) != (PREVIOUS_COMMIT, evidence.target_commit):
        raise RuntimeError("Only the exact Issue207 previous/target pair is eligible")
    if (backup_sha256, rehearsal_sha256) != (evidence.backup_sha256, evidence.rehearsal_sha256):
        raise RuntimeError("Reviewed backup or rehearsal proof is missing or changed")
    if (backend, frontend) != (evidence.backend, evidence.frontend):
        raise RuntimeError("Both exact immutable OCI images must match the reviewed release")
    instant = now if now is not None else datetime.now(timezone.utc)
    if instant.tzinfo is None:
        raise RuntimeError("Review requires a timezone-aware clock")
    if not (evidence.completed_at <= instant <= evidence.completed_at + EVIDENCE_LIFETIME):
        raise RuntimeError("Issue207 evidence is expired or not yet valid")
    trees = {
        _git(repo, "rev-parse", "--verify", f"{commit}^{{tree}}")
        for commit in (previous, MASTER_EQUIVALENT_COMMIT)
    }
    if len(trees) != 1:
        raise RuntimeError("Live release and its master equivalent differ")
    _git(repo, "merge-base", "--is-ancestor", MASTER_EQUIVALENT_COMMIT, REVIEWED_SOURCE_COMMIT)
    _git(repo, "merge-base", "--is-ancestor", REVIEWED_SOURCE_COMMIT, target)
    verify_exact_sensitive_diff(
        repo, previous, target, EXPECTED_SENSITIVE_DIFF, EXPECTED_BLOBS
    )
    return True


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Exact Issue207 one-time production eligibility gate")
    p.add_argument("--repo", type=Path, required=True)
    for name in ("previous", "target", "backup-sha256", "rehearsal-sha256", "backend", "frontend"):
        p.add_argument("--" + name, required=True)
    args = p.parse_args(argv)
    try:
        verify_one_time_issue207_release(**vars(args), evidence=EVIDENCE)
    except RuntimeError as error:
        print("BLOCKED: " + str(error), file=sys.stderr)
        return 1
    print("ISSUE207_RELEASE_GATE=PASS (eligibility only; production environment approval required)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
