"""Append-only evidence. Only a local operator can accept a baseline."""

import hashlib
import json
import re
import sqlite3
from contextlib import closing, contextmanager

ID = r"[A-Za-z0-9][A-Za-z0-9._:-]{0,119}"
SHA = r"[0-9a-f]{64}"
ARTIFACT = r"s3://[a-z0-9.-]+/[a-zA-Z0-9_./=+-]+"
PROTOCOL = (
    "hypothesis",
    "change",
    "criteria",
    "limits",
    "revision",
    "dataset",
    "settings",
    "claim",
)
REPORT = ("result", "cost", "uncertainty", "next_step", "uri", "sha256", "outcome")
BASE = ("project", "run", "actor", "action")
FIELDS = set(BASE + PROTOCOL + REPORT + ("parent",))


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def check_fields(data, required, optional=()):
    require(
        isinstance(data, dict)
        and set(required) <= data.keys() <= set(required) | set(optional),
        f"Expected {', '.join(required)}. Optional {', '.join(optional)}",
    )
    for key, value in data.items():
        require(
            isinstance(value, str) and 0 < len(value.strip()) <= 1500, f"Invalid {key}"
        )
        if key in (*BASE, "parent"):
            require(re.fullmatch(ID, value), f"Invalid {key}")
        require(
            not re.search(
                r"(?i)(?:-----BEGIN .*PRIVATE KEY|bearer\s+|(?:password|api[_-]?key|token|secret|signature)\s*[:=]|://\S+@)",
                value,
            ),
            "Remove credentials and signed links",
        )


class Ledger:
    def __init__(self, path):
        self.path = path
        with self.transaction() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS events(
                project TEXT, run TEXT, phase TEXT, parent TEXT, fingerprint TEXT,
                body TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY(project,run,phase))""")
            db.execute(
                "CREATE INDEX IF NOT EXISTS by_protocol ON events(project,fingerprint)"
            )

    @contextmanager
    def transaction(self):
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def get(db, project, run, phase):
        row = db.execute(
            "SELECT body FROM events WHERE project=? AND run=? AND phase=?",
            (project, run, phase),
        ).fetchone()
        require(row, f"Missing {phase} for {run}")
        return json.loads(row[0])

    @staticmethod
    def baseline(db, project):
        row = db.execute(
            "SELECT run FROM events WHERE project=? AND phase='accepted' ORDER BY rowid DESC LIMIT 1",
            (project,),
        ).fetchone()
        return row[0] if row else None

    @staticmethod
    def append(db, event, phase, fingerprint=None):
        project, run = event["project"], event["run"]
        body = encode(event)
        row = db.execute(
            "SELECT body FROM events WHERE project=? AND run=? AND phase=?",
            (project, run, phase),
        ).fetchone()
        if row:
            require(row[0] == body, f"{phase} already recorded. Use a new run ID")
            return {"duplicate": True, "run": run}
        db.execute(
            "INSERT INTO events(project,run,phase,parent,fingerprint,body) VALUES (?,?,?,?,?,?)",
            (project, run, phase, event.get("parent"), fingerprint, body),
        )
        return {"recorded": phase, "run": run, "event_sha256": digest(event)}

    def contribute(self, event):
        check_fields(event, BASE, FIELDS.difference(BASE))
        project, run, action = event["project"], event["run"], event["action"]
        with self.transaction() as db:
            if action == "finish":
                check_fields(event, BASE + REPORT)
                plan = self.get(db, project, run, "plan")
                require(plan["actor"] == event["actor"], "Actor changed")
                require(
                    event["outcome"]
                    in ("pass", "fail", "inconclusive", "contradicted"),
                    "Invalid outcome",
                )
                require(
                    re.fullmatch(SHA, event["sha256"])
                    and re.fullmatch(ARTIFACT, event["uri"]),
                    "Expected a private S3 URI and SHA-256",
                )
                return self.append(db, dict(event, parent=plan.get("parent")), "report")
            if action == "start":
                check_fields(event, BASE + PROTOCOL, ("parent",))
                require(
                    event["claim"] in ("predictive", "measurement"),
                    "Choose predictive or measurement",
                )
                require(
                    re.fullmatch(r"[0-9a-f]{40}", event["revision"]),
                    "Pin a full git commit",
                )
                if "parent" in event:
                    require(
                        db.execute(
                            "SELECT 1 FROM events WHERE project=? AND run=?",
                            (project, event["parent"]),
                        ).fetchone(),
                        "Unknown parent",
                    )
                fingerprint = digest(
                    {k: " ".join(event[k].lower().split()) for k in PROTOCOL}
                )
                prior = db.execute(
                    "SELECT run FROM events WHERE project=? AND fingerprint=? AND run<>?",
                    (project, fingerprint, run),
                ).fetchone()
                if prior:
                    return {
                        "duplicate_of": prior[0],
                        "next": "Use reproduce with that parent for an independent check",
                    }
                return self.append(
                    db,
                    dict(event, baseline=self.baseline(db, project)),
                    "plan",
                    fingerprint,
                )
            require(action in ("reproduce", "unseen"), "Unknown action")
            check_fields(
                event, BASE + ("parent",) + (("dataset",) if action == "unseen" else ())
            )
            parent = event["parent"]
            plan = self.get(db, project, parent, "plan")
            require(
                plan["action"] == "start"
                and plan["actor"].casefold() != event["actor"].casefold(),
                "Use an independent actor and original candidate",
            )
            self.get(db, project, parent, "report")
            if action == "unseen":
                require(
                    plan["claim"] == "predictive"
                    and event["dataset"].casefold() != plan["dataset"].casefold(),
                    "Require a different, previously sealed dataset",
                )
            return self.append(db, {**plan, **event}, "plan")

    def history(self, project, query="", offset=0):
        require(
            isinstance(project, str) and re.fullmatch(ID, project), "Invalid project"
        )
        require(
            isinstance(query, str)
            and len(query) <= 200
            and type(offset) is int
            and offset >= 0,
            "Invalid search",
        )
        with self.transaction() as db:
            rows = db.execute(
                """SELECT phase,created,body FROM events WHERE project=? AND instr(lower(body),lower(?))
                              ORDER BY rowid DESC LIMIT 11 OFFSET ?""",
                (project, query, offset),
            ).fetchall()
            return {
                "project": project,
                "baseline": self.baseline(db, project),
                "next_offset": offset + 10 if len(rows) > 10 else None,
                "history": [
                    {"phase": phase, "at": at, "event": json.loads(body)}
                    for phase, at, body in rows[:10]
                ],
            }

    def accept(
        self, project, candidate, reproduction, unseen, review_uri, review_sha256
    ):
        """Offline operator attests identities, artifact readbacks, criteria and dataset isolation."""
        require(
            re.fullmatch(ARTIFACT, review_uri) and re.fullmatch(SHA, review_sha256),
            "Provide a verified review artifact",
        )
        with self.transaction() as db:
            origin = self.get(db, project, candidate, "plan")
            require(
                origin["action"] == "start"
                and origin["baseline"] == self.baseline(db, project),
                "Stale or invalid candidate",
            )
            checks = [(candidate, "start"), (reproduction, "reproduce")]
            if origin["claim"] == "predictive":
                require(unseen, "Predictive results require unseen data")
                checks.append((unseen, "unseen"))
            hashes = set()
            for run, action in checks:
                plan = self.get(db, project, run, "plan")
                result = self.get(db, project, run, "report")
                require(
                    plan["action"] == action
                    and (action == "start" or plan["parent"] == candidate),
                    "Unrelated run",
                )
                require(
                    result["outcome"] == "pass" and result["sha256"] not in hashes,
                    "Each check must independently pass",
                )
                hashes.add(result["sha256"])
            for phase, body in db.execute(
                "SELECT phase,body FROM events WHERE project=? AND parent=?",
                (project, candidate),
            ):
                event = json.loads(body)
                if phase == "plan" and event["action"] in ("reproduce", "unseen"):
                    require(
                        self.get(db, project, event["run"], "report")["outcome"]
                        == "pass",
                        "Conflicting result. Start a revised candidate",
                    )
            return self.append(
                db,
                dict(
                    project=project,
                    run=candidate,
                    previous=origin["baseline"],
                    reproduction=reproduction,
                    unseen=unseen,
                    review_uri=review_uri,
                    review_sha256=review_sha256,
                ),
                "accepted",
            )
