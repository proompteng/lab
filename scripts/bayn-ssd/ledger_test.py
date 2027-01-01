import unittest
from unittest.mock import patch

import ledger


class LedgerChecks(unittest.TestCase):
    def test_rebind_preserves_ordinal_and_volume(self):
        before = {"uid": "old", "pv": "source", "bytes": 4096}
        claim = {"metadata": {"uid": "new"}, "spec": {"volumeName": "target"}}
        file = {
            "name": f"{ledger.CLUSTER}_1.tigerbeetle",
            "bytes": 4096,
            "sha256": "a" * 64,
        }
        receipt = {
            "source": {
                "metadata": {"name": "data-ledger-1", "uid": "old"},
                "spec": {"volumeName": "source"},
            },
            "target": {
                "metadata": {"name": "bayn-ssd-data-ledger-1"},
                "spec": {"volumeName": "target"},
            },
            "proof": {"ledger": file},
        }
        ledger.check_receipt(1, receipt, claim, before)
        for key, value in (
            ("name", f"{ledger.CLUSTER}_0.tigerbeetle"),
            ("bytes", 240),
            ("sha256", ""),
        ):
            with (
                self.subTest(key=key),
                patch.dict(file, {key: value}),
                self.assertRaises(RuntimeError),
            ):
                ledger.check_receipt(1, receipt, claim, before)
        with self.assertRaisesRegex(RuntimeError, "wrong SSD"):
            claim["spec"]["volumeName"] = "other"
            ledger.check_receipt(1, receipt, claim, before)

    def test_check_running_replica(self):
        path = f"/var/lib/tigerbeetle/{ledger.CLUSTER}_1.tigerbeetle"
        ack = f"data file already exists for {path}"
        for arch, flags in [("x86_64", "02150002"), ("aarch64", "02610002")]:
            pod = f"{arch}\n600 0:0 4096\next4 /dev/rbd17\n/tigerbeetle start --addresses=a,b,c {path}\n{flags}"
            with patch.object(ledger, "kube", side_effect=[pod, ack]):
                ledger.check_process(1, ["a", "b", "c"], "ssd")
            for bad, log in [
                (pod, "formatted"),
                (pod.replace("rbd17", "nvme0n1"), ack),
                (pod.replace("a,b,c", "x,y,z"), ack),
                (pod.replace(flags, "02"), ack),
            ]:
                with (
                    patch.object(ledger, "kube", side_effect=[bad, log]),
                    self.assertRaises(RuntimeError),
                ):
                    ledger.check_process(1, ["a", "b", "c"], "ssd")


if __name__ == "__main__":
    unittest.main()
