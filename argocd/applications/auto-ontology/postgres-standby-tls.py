"""Require hostname-verified TLS for the registered PostgreSQL standbys."""

from pathlib import Path

STANDBY_ROOTS = {
    "glitchtip-pg-ro.glitchtip.svc.cluster.local": "/etc/glitchtip-ca/ca.crt",
    "jangar-db-ro.jangar.svc.cluster.local": "/etc/jangar-ca/ca.crt",
}


def patch_connector(source):
    postgres_url = (
        'f"postgresql://{_enc(user)}:{_enc(password)}@{host}:{port}/{_enc(database)}"'
    )
    if source.count(postgres_url) != 1:
        raise SystemExit("Review the PostgreSQL standby TLS patch against the new image")
    tls_options = {
        host: f"?sslmode=verify-full&sslrootcert={path}"
        for host, path in STANDBY_ROOTS.items()
    }
    return source.replace(
        postgres_url,
        postgres_url + f"\n            + {tls_options!r}.get(host, '')",
    )


if __name__ == "__main__":
    module = Path("/app/auto_ontology/connectors/connection_string_factory.py")
    patched = patch_connector(module.read_text())
    compile(patched, str(module), "exec")
    Path("/work/connection_string_factory.py").write_text(patched)
