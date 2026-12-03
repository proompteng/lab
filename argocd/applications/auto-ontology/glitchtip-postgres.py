"""Require hostname-verified TLS for the pinned GlitchTip standby connector."""

from pathlib import Path


def patch_connector(source):
    postgres_url = (
        'f"postgresql://{_enc(user)}:{_enc(password)}@{host}:{port}/{_enc(database)}"'
    )
    if source.count(postgres_url) != 1:
        raise SystemExit("Review the GlitchTip TLS patch against the new image")
    return source.replace(
        postgres_url,
        postgres_url
        + "\n            + (\n"
        + '                "?sslmode=verify-full&sslrootcert=/etc/glitchtip-ca/ca.crt"\n'
        + '                if host == "glitchtip-pg-ro.glitchtip.svc.cluster.local"\n'
        + '                else ""\n'
        + "            )",
    )


if __name__ == "__main__":
    module = Path("/app/auto_ontology/connectors/connection_string_factory.py")
    patched = patch_connector(module.read_text())
    compile(patched, str(module), "exec")
    Path("/work/connection_string_factory.py").write_text(patched)
