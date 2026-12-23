"""在 AW 的 NDJSON 批次和示例 Java CLI 之间转换，仅使用标准库。"""
import base64
import json
import os
from pathlib import Path
import subprocess


def encode(item):
    raw = item["value"]
    data = raw.encode("utf-8") if isinstance(raw, str) else b""
    return item["id"] + "\t" + base64.b64encode(data).decode("ascii") + "\n"


def main():
    with Path(os.environ["AW_INPUT_FILE"]).open(encoding="utf-8") as stream:
        request = "".join(encode(json.loads(line)) for line in stream)
    cli = subprocess.run(
        ["java", "-jar", "lib/convert.jar"],
        input=request.encode("ascii"),
        stdout=subprocess.PIPE,
        check=True,
        timeout=60,
    )
    Path(os.environ["AW_RESULT_FILE"]).write_bytes(cli.stdout)


if __name__ == "__main__":
    main()
