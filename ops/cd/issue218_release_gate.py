"""Exact, one-time Issue218 production promotion witness.

Eligibility only: cannot approve production, alter GitHub's protected
environment, or bypass the Debian pull-only deploy agent. The guarded bytes are
reviewed here. The merge commit, images, backup, rehearsal and live-migration
receipt do not exist yet, so EVIDENCE stays None (everything blocked) until a
separate reviewed change records them; see docs/issue218-production-release.md.
"""

from __future__ import annotations

import argparse
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from issue87_release_gate import _git, verify_exact_sensitive_diff

PREVIOUS_COMMIT = "347bd5c88645626fdb28cf376a4cfce387f3c9e7"
TARGET_COMMIT = "59efe556dc9bd7d20e8341e376305fadcba24b86"
EVIDENCE_LIFETIME = timedelta(hours=48)

EXPECTED_SENSITIVE_DIFF = {
    "backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql": "A",
    "backend/prisma/schema.prisma": "M",
    "docker-compose.prod.yml": "M",
}
EXPECTED_BLOBS = {
    "backend/prisma/migrations/20261230143500_email_auth_flows/migration.sql":
        "94fa038961c0b4d8bb2c5b9db354b2413eb2a7b1",
    "backend/prisma/schema.prisma":
        "0c2acfc9793cc1b9f4c256b367f90d59d7508949",
    "docker-compose.prod.yml":
        "2d9bb67dbd608d7f81ffb33a8cf5bf1535438fa0",
}


@dataclass(frozen=True)
class Evidence:
    target_commit: str
    backup_sha256: str
    rehearsal_sha256: str
    live_migration_sha256: str
    backend: str
    frontend: str
    authorized_at: datetime  # timezone-aware start of the one-time eligibility window


# Filled only by a separate reviewed change after the server produced the
# backup, isolated rehearsal and live-migration receipts. Until then all
# promotions for this pair are blocked.
EVIDENCE: Evidence | None = Evidence(
    target_commit=TARGET_COMMIT,
    backup_sha256="5ee0187009fbf1833be1ad3f7ab241c6d2fd36cf8cec7dda97d30007b4e62cde",
    rehearsal_sha256="2998c23d0b1facabbc0d17fd5fe5d86f077c2b2ad4fd714675ef02f1c1d6dc86",
    live_migration_sha256="c9f6c126f998c0216700adec3d8a12f18188e2ecfe071ea315b04a3f173a23e7",
    backend="ghcr.io/bielxdh3/demanage-backend@sha256:15b365bbd5f200b4b717ee3e1a6b9d3f3aab7984dc2bc2fddd96736bff469521",
    frontend="ghcr.io/bielxdh3/demanage-frontend@sha256:011e727c8ebbb6d95d872cfb4227ec3ee30d5692648466ed82921afd185c4a9e",
    authorized_at=datetime(2027, 1, 1, 9, 2, tzinfo=timezone.utc),
)


def verify_one_time_issue218_release(
    *, repo: Path, previous: str, target: str,
    backup_sha256: str, rehearsal_sha256: str, live_migration_sha256: str,
    backend: str, frontend: str,
    now: datetime | None = None, evidence: Evidence | None = None,
) -> bool:
    if evidence is None:
        raise RuntimeError("Issue218 release evidence has not been reviewed")
    if (previous, target) != (PREVIOUS_COMMIT, TARGET_COMMIT) or evidence.target_commit != TARGET_COMMIT:
        raise RuntimeError("Only the exact Issue218 previous/target pair is eligible")
    if (backup_sha256, rehearsal_sha256, live_migration_sha256) != (
        evidence.backup_sha256,
        evidence.rehearsal_sha256,
        evidence.live_migration_sha256,
    ):
        raise RuntimeError("A reviewed backup, rehearsal or live-migration proof is missing or changed")
    if (backend, frontend) != (evidence.backend, evidence.frontend):
        raise RuntimeError("Both exact immutable OCI images must match the reviewed release")
    instant = now if now is not None else datetime.now(timezone.utc)
    if not isinstance(instant, datetime) or instant.tzinfo is None or instant.utcoffset() is None:
        raise RuntimeError("Review requires a timezone-aware clock")
    instant = instant.astimezone(timezone.utc)
    authorized_at = evidence.authorized_at
    if (not isinstance(authorized_at, datetime) or authorized_at.tzinfo is None
            or authorized_at.utcoffset() is None):
        raise RuntimeError("Issue218 authorization timestamp must be timezone-aware")
    authorized_at = authorized_at.astimezone(timezone.utc)
    if not (authorized_at <= instant <= authorized_at + EVIDENCE_LIFETIME):
        raise RuntimeError("Issue218 evidence is outside its 48-hour eligibility window")
    _git(repo, "merge-base", "--is-ancestor", previous, target)
    verify_exact_sensitive_diff(
        repo, previous, target, EXPECTED_SENSITIVE_DIFF, EXPECTED_BLOBS
    )
    return True


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Exact Issue218 one-time production eligibility gate")
    p.add_argument("--repo", type=Path, required=True)
    for name in (
        "previous", "target", "backup-sha256", "rehearsal-sha256",
        "live-migration-sha256", "backend", "frontend",
    ):
        p.add_argument("--" + name, required=True)
    args = p.parse_args(argv)
    try:
        verify_one_time_issue218_release(**vars(args), evidence=EVIDENCE)
    except RuntimeError as error:
        print("BLOCKED: " + str(error), file=sys.stderr)
        return 1
    print("ISSUE218_RELEASE_GATE=PASS (eligibility only; protected approval remains required)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())