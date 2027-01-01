"""Run in-cluster with one Bayn OBC's existing credentials while writers are stopped."""

import hashlib
import json
import os
from contextlib import closing


def scan(client, bucket):
    if client.get_bucket_versioning(Bucket=bucket).get("Status"):
        raise ValueError("versioned bucket requires a version-aware copy")
    if client.list_multipart_uploads(Bucket=bucket, MaxUploads=1).get("Uploads"):
        raise ValueError("unresolved multipart upload")
    digest = hashlib.sha256()
    size = count = 0
    previous = ""
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket):
        for item in page.get("Contents", []):
            key = item["Key"]
            if key <= previous:
                raise ValueError("list order or duplicate key")
            previous = key
            obj = client.get_object(Bucket=bucket, Key=key, IfMatch=item["ETag"])
            body = hashlib.sha256()
            length = 0
            with closing(obj["Body"]) as stream:
                while chunk := stream.read(8 << 20):
                    body.update(chunk)
                    length += len(chunk)
            if length != item["Size"] or length != obj["ContentLength"]:
                raise ValueError("truncated object")
            fields = (
                "Metadata",
                "ContentType",
                "ContentEncoding",
                "ContentDisposition",
                "ContentLanguage",
                "CacheControl",
                "Expires",
            )
            meta = {k: obj.get(k) for k in fields}
            tags = client.get_object_tagging(Bucket=bucket, Key=key)["TagSet"]
            acl = client.get_object_acl(Bucket=bucket, Key=key)
            grants = sorted(json.dumps(g, sort_keys=True) for g in acl["Grants"])
            row = [
                key,
                length,
                body.hexdigest(),
                meta,
                sorted(tags, key=lambda t: t["Key"]),
                acl["Owner"],
                grants,
            ]
            digest.update(json.dumps(row, sort_keys=True, default=str).encode() + b"\n")
            count += 1
            size += length
    if not count:
        raise ValueError("empty bucket")
    return {"objects": count, "bytes": size, "content_sha256": digest.hexdigest()}


if __name__ == "__main__":
    import boto3

    bucket = os.environ["BAYN_OBJECT_BUCKET"]
    if bucket != "cnpg-bayn" and not bucket.startswith("bayn-research-captures-"):
        raise SystemExit("unexpected Bayn bucket")
    client = boto3.client(
        "s3",
        endpoint_url="http://rook-ceph-rgw-objectstore.rook-ceph.svc:80",
        region_name="us-east-1",
        aws_access_key_id=os.environ["AWS_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
    )
    print(json.dumps(scan(client, bucket), sort_keys=True))
