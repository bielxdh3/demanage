"""Exact, one-time Issue207 production promotion witness.

Eligibility only: cannot approve production, alter GitHub's protected
environment, or bypass the Debian pull-only deploy agent. The guarded bytes are
reviewed here. EVIDENCE names the one release, images, backup, rehearsal and
live-migration receipt that are eligible; anything else, or anything outside
its 48-hour window, is blocked. The installation runbook is kept in the
operator's private infrastructure; generic steps are in docs/database-migrations.md.
"""

from __future__ import annotations

import argparse
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

from issue87_release_gate import _git, verify_exact_sensitive_diff

PREVIOUS_COMMIT = "39f00c0e793e93caac1252d5a5631911808b7ee6"
TARGET_COMMIT = "347bd5c88645626fdb28cf376a4cfce387f3c9e7"
EVIDENCE_LIFETIME = timedelta(hours=48)
EVIDENCE_AUTHORIZED_AT = datetime(2026, 12, 30, 13, 5, 20, tzinfo=timezone.utc)

EXPECTED_SENSITIVE_DIFF = {
    "backend/prisma/migrations/20261229153000_virki_idp/migration.sql": "A",
    "backend/prisma/schema.prisma": "M",
}
EXPECTED_BLOBS = {
    "backend/prisma/migrations/20261229153000_virki_idp/migration.sql":
        "235191d2e1a0abc5d5961f0d96116e700e720ce9",
    "backend/prisma/schema.prisma":
        "5d0bd5bdd2e4f5d52eb00d84b27f8ef77702bd5c",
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


# Proofs are pinned to the one exact target and release pair. The authorisation
# window starts at this UTC timestamp and expires 48 hours later.
EVIDENCE: Evidence | None = Evidence(
    target_commit=TARGET_COMMIT,
    backup_sha256="3246e661e47a0fc3c67cc3566c7401d1075922fa5696aeaa0ade720f24ecf9eb",
    rehearsal_sha256="6200bf31a545ad1b8bc48608a9ba612d943b3ab3afa843d6f266b87ca388edd4",
    live_migration_sha256="9d39eaccf26109230e4dbcd02d3edb0a60a7374ce37e7a8ae1a363fb88b3c094",
    backend=(
        "ghcr.io/bielxdh3/demanage-backend@sha256:"
        "94945ec1de1c18404419238241e617400b94303b312afb692e257217670135c7"
    ),
    frontend=(
        "ghcr.io/bielxdh3/demanage-frontend@sha256:"
        "535456e2324106f3d2223a5d6ade7d23fdcdc273c645f1027dcd02ccdb4eb184"
    ),
    authorized_at=EVIDENCE_AUTHORIZED_AT,
)


def verify_one_time_issue207_release(
    *, repo: Path, previous: str, target: str,
    backup_sha256: str, rehearsal_sha256: str, live_migration_sha256: str,
    backend: str, frontend: str,
    now: datetime | None = None, evidence: Evidence | None = None,
) -> bool:
    if evidence is None:
        raise RuntimeError("Issue207 release evidence has not been reviewed")
    if (previous, target) != (PREVIOUS_COMMIT, TARGET_COMMIT) or evidence.target_commit != TARGET_COMMIT:
        raise RuntimeError("Only the exact Issue207 previous/target pair is eligible")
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
        raise RuntimeError("Issue207 authorization timestamp must be timezone-aware")
    authorized_at = authorized_at.astimezone(timezone.utc)
    if not (authorized_at <= instant <= authorized_at + EVIDENCE_LIFETIME):
        raise RuntimeError("Issue207 evidence is outside its 48-hour eligibility window")
    _git(repo, "merge-base", "--is-ancestor", previous, target)
    verify_exact_sensitive_diff(
        repo, previous, target, EXPECTED_SENSITIVE_DIFF, EXPECTED_BLOBS
    )
    return True


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Exact Issue207 one-time production eligibility gate")
    p.add_argument("--repo", type=Path, required=True)
    for name in (
        "previous", "target", "backup-sha256", "rehearsal-sha256",
        "live-migration-sha256", "backend", "frontend",
    ):
        p.add_argument("--" + name, required=True)
    args = p.parse_args(argv)
    try:
        verify_one_time_issue207_release(**vars(args), evidence=EVIDENCE)
    except RuntimeError as error:
        print("BLOCKED: " + str(error), file=sys.stderr)
        return 1
    print("ISSUE207_RELEASE_GATE=PASS (eligibility only; protected approval remains required)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
