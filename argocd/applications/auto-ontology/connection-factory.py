"""Configure verified standby TLS and source passwords from mounted Secrets."""

from pathlib import Path

STANDBY_ROOTS = {
    "glitchtip-pg-ro.glitchtip.svc.cluster.local": "/etc/glitchtip-ca/ca.crt",
    "jangar-db-ro.jangar.svc.cluster.local": "/etc/jangar-ca/ca.crt",
}

READER_PASSWORDS = {
    ("postgresql", "jangar-db-ro.jangar.svc.cluster.local", "5432", "jangar", "jangar_audit_ro"): "jangar",
    ("clickhouse", "torghut-clickhouse.torghut.svc.cluster.local", "8123", "signal", "torghut_audit_ro"): "torghut",
}


def patch_connector(source):
    signature = '    conn_type = str(connection.get("type") or "").strip().lower()\n'
    postgres_url = (
        'f"postgresql://{_enc(user)}:{_enc(password)}@{host}:{port}/{_enc(database)}"'
    )
    if source.count(signature) != 1 or source.count(postgres_url) != 1:
        raise SystemExit("Review the connection factory patch against the new image")
    tls_options = {
        host: f"?sslmode=verify-full&sslrootcert={path}"
        for host, path in STANDBY_ROOTS.items()
    }
    password_lookup = f'''
    if connection.get("password") == "mounted-audit-reader":
        from pathlib import Path

        identity = (conn_type, *(str(connection.get(key, "")) for key in ("host", "port", "database", "user")))
        reader = {READER_PASSWORDS!r}.get(identity)
        if reader is None:
            raise ValueError("No mounted audit credential for this connection")
        password = (Path("/etc/audit-reader-passwords") / reader).read_text().strip()
        if not password:
            raise ValueError("The mounted audit credential is empty")
        connection = dict(connection, password=password)
'''
    return source.replace(signature, signature + password_lookup).replace(
        postgres_url,
        postgres_url + f"\n            + {tls_options!r}.get(host, '')",
    )


if __name__ == "__main__":
    module = Path("/app/auto_ontology/connectors/connection_string_factory.py")
    patched = patch_connector(module.read_text())
    compile(patched, str(module), "exec")
    Path("/work/connection_string_factory.py").write_text(patched)
