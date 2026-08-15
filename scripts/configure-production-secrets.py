#!/usr/bin/env python3
"""Configure production secrets without exposing them in shell history."""

from __future__ import annotations

from getpass import getpass
from pathlib import Path
import os
import re
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
ENV_PATH = ROOT / ".env.production"
OPENAI_KEY_PATTERN = re.compile(r"sk-(?:proj-)?[A-Za-z0-9_-]{20,}")


def has_usable_password_hash(contents: str) -> bool:
    for line in contents.splitlines():
        if not line.startswith("ADMIN_PASSWORD_HASH="):
            continue
        value = line.split("=", 1)[1].strip().strip("'\"")
        return value.startswith(("$2a$", "$2b$", "$2y$"))
    return False


def hash_password(password: str) -> str:
    result = subprocess.run(
        [
            "sudo",
            "docker",
            "run",
            "--rm",
            "-i",
            "caddy:2-alpine",
            "sh",
            "-c",
            'IFS= read -r password; caddy hash-password --plaintext "$password"',
        ],
        input=f"{password}\n",
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        message = result.stderr.strip() or "Caddy no pudo generar el hash"
        raise RuntimeError(message)
    password_hash = result.stdout.strip()
    if not password_hash.startswith(("$2a$", "$2b$", "$2y$")):
        raise RuntimeError("Caddy devolvió un hash inesperado")
    return password_hash


def update_dotenv(contents: str, updates: dict[str, str]) -> str:
    remaining = dict(updates)
    output: list[str] = []
    for line in contents.splitlines():
        key = line.split("=", 1)[0] if "=" in line else ""
        if key in remaining:
            output.append(f"{key}={remaining.pop(key)}")
        else:
            output.append(line)
    if remaining:
        if output and output[-1]:
            output.append("")
        output.extend(f"{key}={value}" for key, value in remaining.items())
    return "\n".join(output) + "\n"


def write_atomically(contents: str) -> None:
    descriptor, temporary_name = tempfile.mkstemp(
        dir=ENV_PATH.parent,
        prefix=".env.production.",
        text=True,
    )
    temporary_path = Path(temporary_name)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(contents)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, ENV_PATH)
        ENV_PATH.chmod(0o600)
    finally:
        if temporary_path.exists():
            temporary_path.unlink()


def main() -> None:
    if not ENV_PATH.exists():
        raise SystemExit(
            "Falta .env.production. Créalo desde .env.production.example primero."
        )

    contents = ENV_PATH.read_text(encoding="utf-8")
    updates: dict[str, str] = {}

    existing_hash_is_usable = has_usable_password_hash(contents)
    password_prompt = "Nueva contraseña del panel"
    if existing_hash_is_usable:
        password_prompt += " (Enter para conservarla)"
    password = getpass(f"{password_prompt}: ")
    if password:
        confirmation = getpass("Confirma la contraseña: ")
        if password != confirmation:
            raise SystemExit("Las contraseñas no coinciden.")
        if len(password) < 14:
            raise SystemExit("Usa una contraseña de al menos 14 caracteres.")
        updates["ADMIN_PASSWORD_HASH"] = f"'{hash_password(password)}'"
    elif not existing_hash_is_usable:
        raise SystemExit("Debes configurar una contraseña válida para publicar el panel.")

    openai_key = getpass("OPENAI_API_KEY completa (Enter para conservarla): ").strip()
    if openai_key:
        if not OPENAI_KEY_PATTERN.fullmatch(openai_key):
            raise SystemExit("La clave OpenAI no tiene un formato completo utilizable.")
        updates["OPENAI_API_KEY"] = openai_key

    if not updates:
        print("Sin cambios.")
        return

    write_atomically(update_dotenv(contents, updates))
    print("Configuración actualizada de forma segura:")
    for key in updates:
        print(f"- {key}: configurada")


if __name__ == "__main__":
    main()
