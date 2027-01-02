"""Cheap Preview-only pending check before installing optional Pillow."""
from datetime import datetime, timezone, timedelta
import json
import os
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, build_opener, HTTPRedirectHandler

PREVIEW = "https://lottery-data-center-preview.liming12345688.workers.dev"
USER_AGENT = "LotteryDataCenter-Preview"
class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

has_work = False
try:
    # Reserve at least four minutes of the existing 15-minute collector job.
    # Never let optional compression cause its primary collection to time out.
    started = int(os.environ.get("IMAGE_VARIANT_JOB_START", "0"))
    if started <= 0 or time.time() - started >= 11 * 60:
        print("Skipping optional compression near collector time limit.")
    elif os.environ.get("COLLECTOR_API_BASE_URL", "").rstrip("/") != PREVIEW or not os.environ.get("COLLECTOR_INGEST_TOKEN"):
        print("Optional compression configuration unavailable.")
    else:
        day = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        query = urlencode({"beijingDate": day, "limit": 1, "afterId": 0})
        request = Request(PREVIEW + "/api/collector/image-variants/pending?" + query,
                          headers={"Authorization": "Bearer " + os.environ["COLLECTOR_INGEST_TOKEN"], "User-Agent": USER_AGENT})
        with build_opener(NoRedirect()).open(request, timeout=15) as result:
            raw = result.read(65537)
            if len(raw) > 65536:
                raise ValueError("large response")
            payload = json.loads(raw)
            has_work = payload.get("beijingDate") == day and (bool(payload.get("items")) or int(payload.get("cleanupPending", 0)) > 0)
except HTTPError as exc:
    if exc.code in (404, 405):
        print("Optional compression API not deployed; skipped.")
    else:
        print(f"Optional compression preflight failed: HTTP {exc.code}", file=sys.stderr)
except Exception:
    print("Optional compression preflight failed.", file=sys.stderr)
if os.environ.get("GITHUB_OUTPUT"):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write("has_work=" + str(has_work).lower() + "\n")
