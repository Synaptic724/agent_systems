#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "pg8000>=1.31.0",
# ]
# ///
"""OS-keyring credential manager and Compose launcher for agent-bus.

Stores NATS and PostgreSQL credentials in Windows Credential Manager using pure
standard-library ``ctypes`` (``advapi32.dll``) on Windows — zero ``pywin32``
dependency, 100% compatible with free-threaded Python 3.14t (``GIL_ENABLED=False``)
and existing ``WinVaultKeyring`` entries under service ``agent-systems.agent-bus``.
Falls back to ``keyring`` on non-Windows platforms. Never prints or logs secrets.

Commands:
    uv run scripts/nats/creds.py init      # Generate missing creds into OS vault
    uv run scripts/nats/creds.py status    # Report presence (never values)
    uv run scripts/nats/creds.py up        # Sync runtime secret mounts and start stack
    uv run scripts/nats/creds.py down      # Stop stack (preserves named volumes)
    uv run scripts/nats/creds.py rotate    # Rotate creds in OS vault, Postgres, and NATS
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
import threading
from typing import Optional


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

_vault_lock = threading.Lock()
_secret_mem_cache: dict[tuple[str, str], str] = {}


# --- Pure-stdlib Windows Credential Manager (compatible with WinVaultKeyring & Python 3.14t) ---

if os.name == "nt":
    import ctypes
    import ctypes.wintypes as _wt

    _CRED_TYPE_GENERIC = 1
    _CRED_PERSIST_LOCAL_MACHINE = 2

    class _CREDENTIALW(ctypes.Structure):
        _fields_ = [
            ("Flags", _wt.DWORD),
            ("Type", _wt.DWORD),
            ("TargetName", _wt.LPWSTR),
            ("Comment", _wt.LPWSTR),
            ("LastWritten", _wt.FILETIME),
            ("CredentialBlobSize", _wt.DWORD),
            ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
            ("Persist", _wt.DWORD),
            ("AttributeCount", _wt.DWORD),
            ("Attributes", ctypes.c_void_p),
            ("TargetAlias", _wt.LPWSTR),
            ("UserName", _wt.LPWSTR),
        ]

    _advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    _advapi32.CredEnumerateW.argtypes = [
        _wt.LPCWSTR,
        _wt.DWORD,
        ctypes.POINTER(_wt.DWORD),
        ctypes.POINTER(ctypes.POINTER(ctypes.POINTER(_CREDENTIALW))),
    ]
    _advapi32.CredEnumerateW.restype = _wt.BOOL
    _advapi32.CredWriteW.argtypes = [ctypes.POINTER(_CREDENTIALW), _wt.DWORD]
    _advapi32.CredWriteW.restype = _wt.BOOL
    _advapi32.CredFree.argtypes = [ctypes.c_void_p]
    _advapi32.CredFree.restype = None


def _winvault_find(service: str, username: str) -> tuple[Optional[str], Optional[str]]:
    """Locate an existing Windows Credential Manager entry matching ``WinVaultKeyring`` semantics.

    Returns ``(target_name, secret_text)`` or ``(None, None)`` if absent.
    """
    count = _wt.DWORD(0)
    creds_ptr = ctypes.POINTER(ctypes.POINTER(_CREDENTIALW))()
    if not _advapi32.CredEnumerateW(None, 0, ctypes.byref(count), ctypes.byref(creds_ptr)):
        return None, None
    try:
        # Prefer exact "<username>@<service>" or "<service>" with matching UserName
        for idx in range(count.value):
            cred = creds_ptr[idx].contents
            if cred.Type != _CRED_TYPE_GENERIC:
                continue
            target = cred.TargetName or ""
            user = cred.UserName or ""
            if target == f"{username}@{service}" or (target == service and user == username):
                size = int(cred.CredentialBlobSize)
                if size <= 0 or not cred.CredentialBlob:
                    return target, ""
                raw = bytes(
                    ctypes.cast(cred.CredentialBlob, ctypes.POINTER(ctypes.c_ubyte * size)).contents
                )
                try:
                    decoded = raw.decode("utf-16-le")
                except UnicodeDecodeError:
                    decoded = raw.decode("utf-8", errors="replace")
                return target, decoded
    finally:
        _advapi32.CredFree(creds_ptr)
    return None, None


def _winvault_write(service: str, username: str, secret_value: str) -> None:
    """Write or update a generic credential in Windows Credential Manager (UTF-16-LE)."""
    existing_target, _ = _winvault_find(service, username)
    target_name = existing_target or f"{username}@{service}"
    blob = secret_value.encode("utf-16-le")
    buf = (ctypes.c_ubyte * len(blob)).from_buffer_copy(blob)
    cred = _CREDENTIALW()
    cred.Flags = 0
    cred.Type = _CRED_TYPE_GENERIC
    cred.TargetName = target_name
    cred.Comment = "agent-systems agent-bus credential"
    cred.CredentialBlobSize = len(blob)
    cred.CredentialBlob = ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte))
    cred.Persist = _CRED_PERSIST_LOCAL_MACHINE
    cred.UserName = username
    if not _advapi32.CredWriteW(ctypes.byref(cred), 0):
        err_code = ctypes.get_last_error()
        raise RuntimeError(f"Windows CredWriteW failed for '{username}' (WinError {err_code}).")


def vault_backend_name() -> str:
    """Return the active OS credential backend identifier."""
    if os.name == "nt":
        return "WinVaultCtypes (stdlib, free-threaded safe)"
    try:
        import keyring

        return type(keyring.get_keyring()).__name__
    except ImportError:
        return "env-only"


def read_vault_password(service: str, key: str) -> Optional[str]:
    """Read a secret from the OS vault (thread-safe, cached in process memory)."""
    cache_key = (service, key)
    with _vault_lock:
        cached = _secret_mem_cache.get(cache_key)
        if cached:
            return cached
        if os.name == "nt":
            _, val = _winvault_find(service, key)
        else:
            import keyring

            val = keyring.get_password(service, key)
        if val:
            _secret_mem_cache[cache_key] = val
        return val


def write_vault_password(service: str, key: str, value: str) -> None:
    """Write a secret to the OS vault and update the in-process cache."""
    cache_key = (service, key)
    with _vault_lock:
        if os.name == "nt":
            _winvault_write(service, key, value)
        else:
            import keyring

            keyring.set_password(service, key, value)
        _secret_mem_cache[cache_key] = value


def default_secrets_dir() -> Path:
    """Return the local outside-of-git directory used for container secret mounts.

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
    """Read a required secret from the OS vault without logging its value.

    Args:
        key: Credential key name inside ``cfg.service_name``.
        cfg: Vault identifier settings.

    Returns:
        Non-empty secret text.

    Raises:
        RuntimeError: When the credential is absent or empty.
    """
    value = read_vault_password(cfg.service_name, key)
    if not value:
        raise RuntimeError(
            f"Credential '{key}' not found in OS vault service '{cfg.service_name}'. "
            "Run: uv run scripts/nats/creds.py init"
        )
    return value


def get_nats_token(cfg: KeyringConfig = DEFAULT_CONFIG) -> str:
    """Return the NATS auth token from ``NATS_TOKEN`` env or OS vault."""
    env_val = os.environ.get("NATS_TOKEN", "").strip()
    if env_val:
        return env_val
    return get_secret(cfg.nats_token_key, cfg)


def get_postgres_password(cfg: KeyringConfig = DEFAULT_CONFIG) -> str:
    """Return the PostgreSQL password from ``AGENT_BUS_PG_PASSWORD`` env or OS vault."""
    env_val = os.environ.get("AGENT_BUS_PG_PASSWORD", "").strip()
    if env_val:
        return env_val
    return get_secret(cfg.postgres_password_key, cfg)


def ensure_credentials(
    rotate: bool = False, cfg: KeyringConfig = DEFAULT_CONFIG
) -> dict[str, str]:
    """Ensure both NATS and Postgres credentials exist in the OS vault.

    Generates URL-safe 192-bit random tokens only when missing (or always when
    ``rotate=True``). Returns a non-secret status map per key.
    """
    status: dict[str, str] = {}
    for key in (cfg.nats_token_key, cfg.postgres_password_key):
        existing = read_vault_password(cfg.service_name, key)
        if existing and not rotate:
            status[key] = "existing"
            continue
        write_vault_password(cfg.service_name, key, secrets.token_urlsafe(24))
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
    """Project OS vault credentials into user-only files for container secret mounts.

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
    """Create missing credentials in OS vault without printing secret values."""
    changes = ensure_credentials(rotate=False)
    return {
        "ok": True,
        "keyring_backend": vault_backend_name(),
        "service": DEFAULT_CONFIG.service_name,
        "credentials": changes,
    }


def cmd_status(args: argparse.Namespace) -> dict[str, object]:
    """Report OS vault presence and secret-mount directory status (no secrets)."""
    secrets_dir = default_secrets_dir()
    return {
        "ok": True,
        "keyring_backend": vault_backend_name(),
        "service": DEFAULT_CONFIG.service_name,
        "nats_token_present": bool(
            read_vault_password(DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.nats_token_key)
        ),
        "postgres_password_present": bool(
            read_vault_password(DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.postgres_password_key)
        ),
        "secrets_dir": str(secrets_dir),
        "nats_auth_mount_exists": (secrets_dir / "nats_auth.conf").exists(),
        "postgres_password_mount_exists": (secrets_dir / "postgres_password.txt").exists(),
    }


def cmd_up(args: argparse.Namespace) -> dict[str, object]:
    """Ensure credentials, project secret mounts, and launch agent-bus stack."""
    changes = ensure_credentials(rotate=False)
    secrets_dir = sync_runtime_secret_files(default_secrets_dir())
    compose_cmd = ["up", "-d"]
    if args.force_recreate:
        compose_cmd.append("--force-recreate")
    proc = _run_compose(compose_cmd, secrets_dir)
    if proc.returncode != 0:
        raise RuntimeError(f"compose up failed (exit {proc.returncode}): {proc.stderr.strip()}")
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
        raise RuntimeError(f"compose stop failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return {"ok": True, "stopped": True}


def cmd_rotate(args: argparse.Namespace) -> dict[str, object]:
    """Rotate NATS and Postgres credentials in OS vault, live Postgres role, and NATS."""
    import pg8000.native as pg_native

    old_pg_pw = read_vault_password(
        DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.postgres_password_key
    )
    changes = ensure_credentials(rotate=True)
    new_pg_pw = get_secret(DEFAULT_CONFIG.postgres_password_key)

    pg_updated = False
    if old_pg_pw:
        conn = None
        try:
            conn = pg_native.Connection(
                host=DEFAULT_CONFIG.postgres_host,
                port=DEFAULT_CONFIG.postgres_port,
                user=DEFAULT_CONFIG.postgres_user,
                password=old_pg_pw,
                database=DEFAULT_CONFIG.postgres_db,
                timeout=5,
            )
            role_ident = pg_native.identifier(DEFAULT_CONFIG.postgres_user)
            pw_lit = pg_native.literal(new_pg_pw)
            conn.run(f"ALTER USER {role_ident} WITH PASSWORD {pw_lit}")
            pg_updated = True
        except Exception as exc:
            write_vault_password(
                DEFAULT_CONFIG.service_name, DEFAULT_CONFIG.postgres_password_key, old_pg_pw
            )
            raise RuntimeError(
                f"Failed to update live Postgres role password; restored previous vault password ({type(exc).__name__})."
            ) from exc
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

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
    """CLI entrypoint for OS vault credential management."""
    parser = argparse.ArgumentParser(description="OS vault credential manager for agent-bus.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_init = sub.add_parser("init", help="Generate missing credentials into OS vault.")
    p_init.set_defaults(func=cmd_init)

    p_status = sub.add_parser("status", help="Show credential presence (never secret values).")
    p_status.set_defaults(func=cmd_status)

    p_up = sub.add_parser("up", help="Sync secret mounts from vault and start NATS + Postgres.")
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
