#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "keyring>=25.0.0",
#   "psycopg[binary]>=3.2.0",
# ]
# ///
"""OS-keyring credential manager and Docker Compose launcher for agent-bus.

Stores NATS and PostgreSQL credentials in the OS keyring (Windows Credential
Manager on Windows) under service ``agent-systems.agent-bus``. Never prints or
logs secret values.

Commands:
    uv run scripts/nats/creds.py init      # Generate missing creds into keyring
    uv run scripts/nats/creds.py status    # Report presence (never values)
    uv run scripts/nats/creds.py up        # Sync runtime secret mounts and start stack
    uv run scripts/nats/creds.py down      # Stop stack (preserves named volumes)
    uv run scripts/nats/creds.py rotate    # Rotate creds in keyring, Postgres, and NATS
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import getpass
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

import keyring


@dataclass(frozen=True)
class KeyringConfig:
    """Fixed identifiers and defaults for agent-bus credential storage."""

    service_name: str = "agent-systems.agent-bus"
    nats_token_key: str = "nats_token"
    postgres_password_key: str = "postgres_password"
    postgres_host: str = "127.0.0.1"
    postgres_port: int = 5433
    postgres_user: str = "agent_bus"
    postgres_db: str = "agent_bus"


DEFAULT_CONFIG = KeyringConfig()
REPO_ROOT = Path(__file__).resolve().parents[2]
COMPOSE_FILE = REPO_ROOT / "docker" / "agent-bus" / "compose.yaml"


def default_secrets_dir() -> Path:
    """Return the local outside-of-git directory used for Docker secret mounts.

    Does not create the directory. Uses ``AGENT_BUS_SECRETS_DIR`` if set,
    otherwise ``%LOCALAPPDATA%/agent-bus/secrets`` on Windows or
    ``~/.local/share/agent-bus/secrets`` on POSIX.
    """
    override = os.environ.get("AGENT_BUS_SECRETS_DIR", "").strip()
    if override:
        return Path(override)
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        return Path(local_app_data) / "agent-bus" / "secrets"
    return Path.home() / ".local" / "share" / "agent-bus" / "secrets"


def get_secret(key: str, cfg: KeyringConfig = DEFAULT_CONFIG) -> str:
    """Read a required secret from the OS keyring without logging its value.

    Args:
        key: Credential key name inside ``cfg.service_name``.
        cfg: Keyring identifier settings.

    Returns:
        Non-empty secret text.

    Raises:
        RuntimeError: When the credential is absent or empty.
    """
    value = keyring.get_password(cfg.service_name, key)
    if not value:
        raise RuntimeError(
            f"Credential '{key}' not found in keyring service '{cfg.service_name}'. "
            "Run: uv run scripts/nats/creds.py init"
        )
    return value


def get_nats_token(cfg: KeyringConfig = DEFAULT_CONFIG) -> str:
    """Return the NATS auth token from ``NATS_TOKEN`` env or OS keyring."""
    env_val = os.environ.get("NATS_TOKEN", "").strip()
    if env_val:
        return env_val
    return get_secret(cfg.nats_token_key, cfg)


def get_postgres_password(cfg: KeyringConfig = DEFAULT_CONFIG) -> str:
    """Return the PostgreSQL password from ``AGENT_BUS_PG_PASSWORD`` env or OS keyring."""
    env_val = os.environ.get("AGENT_BUS_PG_PASSWORD", "").strip()
    if env_val:
        return env_val
    return get_secret(cfg.postgres_password_key, cfg)


def ensure_credentials(
    rotate: bool = False, cfg: KeyringConfig = DEFAULT_CONFIG
) -> dict[str, str]:
    """Ensure both NATS and Postgres credentials exist in the OS keyring.

    Generates URL-safe 192-bit random tokens only when missing (or always when
    ``rotate=True``). Returns a non-secret status map per key.
    """
    status: dict[str, str] = {}
    for key in (cfg.nats_token_key, cfg.postgres_password_key):
        existing = keyring.get_password(cfg.service_name, key)
        if existing and not rotate:
            status[key] = "existing"
            continue
        keyring.set_password(cfg.service_name, key, secrets.token_urlsafe(24))
        status[key] = "rotated" if existing else "created"
    return status


def _restrict_directory_acl(directory: Path) -> None:
    """Restrict the local secret-mount directory to the current user."""
    if os.name == "nt":
        user = getpass.getuser()
        subprocess.run(
            ["icacls", str(directory), "/inheritance:r", "/grant:r", f"{user}:(OI)(CI)F"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        os.chmod(directory, 0o700)


def sync_runtime_secret_files(
    secrets_dir: Path, cfg: KeyringConfig = DEFAULT_CONFIG
) -> Path:
    """Project keyring credentials into user-only files for Docker secret mounts.

    Writes ``nats_auth.conf`` and ``postgres_password.txt`` inside
    ``secrets_dir`` with LF line endings and returns ``secrets_dir``.
    """
    secrets_dir.mkdir(parents=True, exist_ok=True)
    _restrict_directory_acl(secrets_dir)

    nats_token = get_secret(cfg.nats_token_key, cfg)
    pg_password = get_secret(cfg.postgres_password_key, cfg)

    nats_auth_file = secrets_dir / "nats_auth.conf"
    pg_pass_file = secrets_dir / "postgres_password.txt"

    nats_auth_file.write_bytes(
        f'authorization {{\n  token: "{nats_token}"\n}}\n'.encode("utf-8")
    )
    pg_pass_file.write_bytes(f"{pg_password}\n".encode("utf-8"))
    if os.name != "nt":
        os.chmod(nats_auth_file, 0o600)
        os.chmod(pg_pass_file, 0o600)
    return secrets_dir


def _run_compose(compose_args: list[str], secrets_dir: Path) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["AGENT_BUS_SECRETS_DIR"] = str(secrets_dir)
    return subprocess.run(
        ["docker", "compose", "-f", str(COMPOSE_FILE), *compose_args],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=False,
    )


def cmd_init(args: argparse.Namespace) -> dict[str, object]:
    """Create missing credentials in OS keyring without printing secret values."""
    changes = ensure_credentials(rotate=False)
    return {
        "ok": True,
        "keyring_backend": type(keyring.get_keyring()).__name__,
        "service": DEFAULT_CONFIG.service_name,
        "credentials": changes,
    }


def cmd_status(args: argparse.Namespace) -> dict[str, object]:
    """Report keyring presence and secret-mount directory status (no secrets)."""
    secrets_dir = default_secrets_dir()
    return {
        "ok": True,
        "keyring_backend": type(keyring.get_keyring()).__name__,
        "service": DEFAULT_CONFIG.service_name,
        "nats_token_present": bool(
            keyring.get_password(DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.nats_token_key)
        ),
        "postgres_password_present": bool(
            keyring.get_password(DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.postgres_password_key)
        ),
        "secrets_dir": str(secrets_dir),
        "nats_auth_mount_exists": (secrets_dir / "nats_auth.conf").exists(),
        "postgres_password_mount_exists": (secrets_dir / "postgres_password.txt").exists(),
    }


def cmd_up(args: argparse.Namespace) -> dict[str, object]:
    """Ensure credentials, project secret mounts, and launch agent-bus Docker stack."""
    changes = ensure_credentials(rotate=False)
    secrets_dir = sync_runtime_secret_files(default_secrets_dir())
    compose_cmd = ["up", "-d"]
    if args.force_recreate:
        compose_cmd.append("--force-recreate")
    proc = _run_compose(compose_cmd, secrets_dir)
    if proc.returncode != 0:
        raise RuntimeError(f"docker compose up failed (exit {proc.returncode}): {proc.stderr.strip()}")
    ps_proc = _run_compose(["ps", "--format", "json"], secrets_dir)
    return {
        "ok": True,
        "credentials": changes,
        "secrets_dir": str(secrets_dir),
        "compose_file": str(COMPOSE_FILE),
        "output": proc.stderr.strip() or proc.stdout.strip(),
        "ps_raw": ps_proc.stdout.strip(),
    }


def cmd_down(args: argparse.Namespace) -> dict[str, object]:
    """Stop agent-bus containers while preserving durable Postgres and JetStream volumes."""
    secrets_dir = default_secrets_dir()
    proc = _run_compose(["stop"], secrets_dir)
    if proc.returncode != 0:
        raise RuntimeError(f"docker compose stop failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return {"ok": True, "stopped": True}


def cmd_rotate(args: argparse.Namespace) -> dict[str, object]:
    """Rotate NATS and Postgres credentials in keyring, live Postgres role, and NATS."""
    import psycopg
    from psycopg import sql

    old_pg_pw = keyring.get_password(
        DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.postgres_password_key
    )
    changes = ensure_credentials(rotate=True)
    new_pg_pw = get_secret(DEFAULT_CONFIG.postgres_password_key)

    pg_updated = False
    if old_pg_pw:
        try:
            with psycopg.connect(
                host=DEFAULT_CONFIG.postgres_host,
                port=DEFAULT_CONFIG.postgres_port,
                user=DEFAULT_CONFIG.postgres_user,
                password=old_pg_pw,
                dbname=DEFAULT_CONFIG.postgres_db,
                connect_timeout=5,
                autocommit=True,
            ) as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        sql.SQL("ALTER USER {} WITH PASSWORD {}").format(
                            sql.Identifier(DEFAULT_CONFIG.postgres_user),
                            sql.Literal(new_pg_pw),
                        )
                    )
            pg_updated = True
        except psycopg.Error as exc:
            # Roll back keyring postgres_password if live DB alteration failed
            keyring.set_password(
                DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.postgres_password_key, old_pg_pw
            )
            raise RuntimeError(
                f"Failed to update live Postgres role password; restored previous keyring password ({type(exc).__name__})."
            ) from exc

    secrets_dir = sync_runtime_secret_files(default_secrets_dir())
    proc = _run_compose(["up", "-d", "--force-recreate", "nats"], secrets_dir)
    if proc.returncode != 0:
        raise RuntimeError(f"Failed recreating NATS after rotation: {proc.stderr.strip()}")
    return {
        "ok": True,
        "credentials": changes,
        "postgres_role_updated": pg_updated,
        "nats_recreated": True,
    }


def main() -> int:
    """CLI entrypoint for keyring credential management."""
    parser = argparse.ArgumentParser(description="Keyring credential manager for agent-bus.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="Generate missing credentials into OS keyring.")
    p_init.set_defaults(func=cmd_init)

    p_status = sub.add_parser("status", help="Show credential presence (never secret values).")
    p_status.set_defaults(func=cmd_status)

    p_up = sub.add_parser("up", help="Sync secret mounts from keyring and start NATS + Postgres.")
    p_up.add_argument("--force-recreate", action="store_true")
    p_up.set_defaults(func=cmd_up)

    p_down = sub.add_parser("down", help="Stop agent-bus containers (keeps volumes).")
    p_down.set_defaults(func=cmd_down)

    p_rotate = sub.add_parser("rotate", help="Rotate NATS and Postgres credentials cleanly.")
    p_rotate.set_defaults(func=cmd_rotate)

    args = parser.parse_args()
    try:
        result = args.func(args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, indent=2))
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
