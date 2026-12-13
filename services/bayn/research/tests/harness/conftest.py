from datetime import UTC, datetime
from io import BytesIO

import pytest
from botocore.exceptions import ClientError

from bayn_research.harness import _storage


class MemoryS3:
    def __init__(self):
        self.objects = {}
        self.reads = []
        self.corrupt = False

    def put_object(self, *, Bucket, Key, Body, IfNoneMatch, Metadata, ContentType):
        assert Bucket == "agents-artifacts" and IfNoneMatch == "*"
        assert ContentType == "application/json"
        if Key in self.objects:
            raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 412}}, "PutObject")
        self.objects[Key] = {"Body": Body, "LastModified": datetime.now(UTC), "Metadata": Metadata}

    def head_object(self, *, Bucket, Key):
        assert Bucket == "agents-artifacts"
        if Key not in self.objects:
            raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 404}}, "HeadObject")
        return self.objects[Key]

    def get_object(self, *, Bucket, Key):
        self.reads.append(Key)
        obj = self.head_object(Bucket=Bucket, Key=Key)
        return {**obj, "Body": BytesIO(b"corrupt" if self.corrupt else obj["Body"])}


@pytest.fixture
def s3(monkeypatch):
    store = MemoryS3()
    monkeypatch.setattr(_storage, "client", lambda: store)
    return store
